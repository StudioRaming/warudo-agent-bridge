using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using Cysharp.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using UnityEngine;
using Warudo.Core;
using Warudo.Core.Attributes;
using Warudo.Core.Plugins;

namespace StudioRaming.WarudoAgentBridge
{
    // WARUDO Agent Bridge runtime. Runs inside WARUDO as a Playground plugin and serves
    // requests that the MCP server / CLI drop into <home>/runtime/requests.
    // https://github.com/StudioRaming/warudo-agent-bridge (MIT)
    [PluginType(Id = "b99388a5-0957-4e7e-bcce-949f657fdb56", Name = "WARUDO Agent Bridge",
        Author = "StudioRaming", Version = "0.3.0",
        Description = "Local MCP/CLI bridge that lets AI agents inspect and control WARUDO.")]
    public sealed partial class AgentBridgePlugin : Plugin
    {
        const string Version = "0.3.0";
        const int Protocol = 2;
        static readonly string[] Features = { "claim", "stopped-marker", "entity-paths", "resources", "character", "pose", "ik", "blueprint", "maintenance", "analysis-render", "plugin-settings", "pointer", "capture-tools", "character-shot", "render-passes", "ui-language", "pointer-guards", "scene-link", "node-add" };

        string home, root, session, leaseOwner, activeRequest;
        DateTime leaseUntil;
        float nextHeartbeat, nextRequest, nextMaintenance;
        bool stopped, busy;
        long logSequence;
        readonly Queue<JObject> logs = new Queue<JObject>();
        readonly object logLock = new object();

        // Operations that never change WARUDO scene state. Everything else needs the write lease.
        static readonly HashSet<string> LeaseFreeOperations = new HashSet<string>
        {
            "status", "lease.status", "runtime.logs",
            "scene.list", "scene.get", "scene.snapshot", "scene.snapshots",
            "asset.types", "asset.fields", "asset.list", "asset.get", "resource.list", "plugin.list", "plugin.fields",
            "camera.get", "camera.capture", "screen.capture", "analysis.capture", "character.shot", "render.pass", "render.isolate",
            "hierarchy.list", "object.get", "object.magica", "component.get", "render.globals",
            "character.expressions", "character.blendshapes", "character.pose.get", "character.pose.save", "character.ik.get",
            "graph.list", "graph.get", "node.fields", "node.types",
            "maintenance.cleanup", "pointer.state", "ui.list", "ui.at", "ui.capture", "screen.diff", "screen.probe", "screen.sequence",
        };

        protected override void OnCreate()
        {
            base.OnCreate();
            string configured = Environment.GetEnvironmentVariable("WARUDO_AGENT_BRIDGE_HOME");
            home = string.IsNullOrWhiteSpace(configured)
                ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".warudo-agent-bridge")
                : Path.GetFullPath(configured);
            root = Path.Combine(home, "runtime");
            foreach (string sub in new[] { "requests", "responses", "evidence", "snapshots" }) Directory.CreateDirectory(Path.Combine(root, sub));
            session = Guid.NewGuid().ToString("N");
            LoadConfig();
            LoadPoseState();
            ResumeLanguageState();
            RestoreLease();
            Application.logMessageReceivedThreaded += ReceiveLog;
            RecoverInterruptedRequests();
            // A client reading state.json at this instant makes File.Replace fail; the first
            // OnUpdate writes the heartbeat again, so the bridge must not fail to start over it.
            try { WriteHeartbeat(); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            nextMaintenance = Time.realtimeSinceStartup + 15f;
            Debug.Log("[WARUDO Agent Bridge] Ready version=" + Version + " session=" + session + " home=" + home);
        }

        protected override void OnDestroy()
        {
            stopped = true;
            Application.logMessageReceivedThreaded -= ReceiveLog;
            ReleaseCharacterOverrides();
            DestroyPointer();
            try { RestoreLanguage("bridge stopped"); } catch (Exception) { }
            PersistLease();
            try { AtomicWrite(Path.Combine(root, "state.json"), Status(true).ToString(Formatting.None)); } catch (Exception) { }
            base.OnDestroy();
        }

        public override void OnUpdate()
        {
            base.OnUpdate();
            if (stopped) return;
            float now = Time.realtimeSinceStartup;
            if (now >= nextHeartbeat)
            {
                nextHeartbeat = now + .5f;
                try { WriteHeartbeat(); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
            if (now >= nextMaintenance)
            {
                nextMaintenance = now + 1800f;
                ScheduleMaintenance();
            }
            PointerTick();
            LanguageTick();
            if (!busy) ApplyOrphanPoseDrops();
            if (busy || now < nextRequest) return;
            nextRequest = now + .05f;
            string path;
            try
            {
                path = Directory.GetFiles(Path.Combine(root, "requests"), "*.json").OrderBy(File.GetCreationTimeUtc).FirstOrDefault();
            }
            catch (IOException) { return; }
            if (path != null) ProcessRequest(path).Forget();
        }

        JObject Status(bool stopping = false)
        {
            return JObject.FromObject(new
            {
                protocol = Protocol, version = Version, features = Features, sessionId = session,
                pid = System.Diagnostics.Process.GetCurrentProcess().Id, stopped = stopping,
                utc = DateTime.UtcNow.ToString("o"), heartbeatEpoch = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                applicationFocused = Application.isFocused, runInBackground = Application.runInBackground, timeScale = Time.timeScale, pointerActive = PointerActive,
                frame = Time.frameCount, deltaTime = Time.unscaledDeltaTime,
                scene = Context.OpenedScene == null ? null : Context.OpenedScene.Name,
                busy, activeRequest,
                leaseOwner = DateTime.UtcNow < leaseUntil ? leaseOwner : null,
                leaseUntilUtc = DateTime.UtcNow < leaseUntil ? leaseUntil.ToString("o") : null,
                renderingPipeline = UnityEngine.Rendering.GraphicsSettings.currentRenderPipeline == null ? "Built-in" : "Scriptable",
                home, mailboxRoot = root, configError
            });
        }

        void WriteHeartbeat() { AtomicWrite(Path.Combine(root, "state.json"), Status().ToString(Formatting.None)); }

        // A Playground reload recreates the plugin. Carry an unexpired lease across it so the
        // agent that held it keeps writing without a gap another agent could slip into.
        string LeaseFile { get { return Path.Combine(root, "lease.json"); } }

        void PersistLease()
        {
            try
            {
                if (DateTime.UtcNow < leaseUntil && leaseOwner != null)
                    AtomicWrite(LeaseFile, JsonConvert.SerializeObject(new { owner = leaseOwner, untilUtc = leaseUntil.ToString("o") }));
                else if (File.Exists(LeaseFile)) File.Delete(LeaseFile);
            }
            catch (Exception) { }
        }

        void RestoreLease()
        {
            try
            {
                if (!File.Exists(LeaseFile)) return;
                JObject saved = ParseObject(File.ReadAllText(LeaseFile));
                File.Delete(LeaseFile);
                DateTime until;
                string owner = (string)saved["owner"];
                if (!string.IsNullOrWhiteSpace(owner) && owner.Length <= 128 &&
                    DateTime.TryParse((string)saved["untilUtc"], CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out until) &&
                    until > DateTime.UtcNow && until < DateTime.UtcNow.AddSeconds(601))
                {
                    leaseOwner = owner;
                    leaseUntil = until;
                }
            }
            catch (Exception) { }
        }

        // A request left claimed by a previous session was interrupted mid-run. Answer it so the
        // waiting client learns the outcome is unknown instead of timing out.
        void RecoverInterruptedRequests()
        {
            foreach (string claimed in Directory.GetFiles(Path.Combine(root, "requests"), "*.claimed"))
            {
                try
                {
                    string id = Path.GetFileNameWithoutExtension(claimed);
                    Guid parsed;
                    string output = Path.Combine(root, "responses", id + ".json");
                    if (Guid.TryParseExact(id, "N", out parsed) && !File.Exists(output))
                    {
                        AtomicWrite(output, JsonConvert.SerializeObject(new { requestId = id, sessionId = session, ok = false, finishedUtc = DateTime.UtcNow.ToString("o"),
                            error = "INTERRUPTED: WARUDO stopped or reloaded the bridge while this request was running. Its effect is unknown; read the state back." }));
                    }
                    File.Delete(claimed);
                }
                catch (IOException) { }
            }
        }

        async UniTask ProcessRequest(string path)
        {
            busy = true;
            string id = Path.GetFileNameWithoutExtension(path);
            string claimed = Path.Combine(Path.GetDirectoryName(path), id + ".claimed");
            // Protocol 2: claim by rename. If the client already withdrew the request, the move fails and nothing runs.
            try { File.Move(path, claimed); }
            catch (IOException) { busy = false; return; }
            catch (UnauthorizedAccessException) { busy = false; return; }

            string operation = "unknown";
            string owner = null;
            JObject response = null;
            try
            {
                Guid parsed;
                if (!Guid.TryParseExact(id, "N", out parsed)) throw new InvalidOperationException("MALFORMED_REQUEST: request filename must be a GUID.");
                if (File.Exists(Path.Combine(root, "responses", id + ".json"))) return; // A completed request never runs twice.
                if (new FileInfo(claimed).Length > 65536) throw new InvalidOperationException("REQUEST_TOO_LARGE: request exceeds 64 KiB.");
                JObject request = ParseObject(File.ReadAllText(claimed));
                int protocol = (int?)request["protocol"] ?? 0;
                if ((protocol != 1 && protocol != 2) || (string)request["requestId"] != id) throw new InvalidOperationException("MALFORMED_REQUEST: protocol/requestId mismatch.");
                if ((string)request["sessionId"] != session) throw new InvalidOperationException("STALE_SESSION: the bridge restarted; read status and send a new request.");
                DateTime created;
                if (!DateTime.TryParse((string)request["createdUtc"], CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out created))
                    throw new InvalidOperationException("MALFORMED_REQUEST: createdUtc must be an ISO-8601 timestamp.");
                if (Math.Abs((DateTime.UtcNow - created).TotalSeconds) > 60) throw new InvalidOperationException("REQUEST_EXPIRED: request age exceeds 60 seconds.");
                owner = (string)request["owner"];
                if (string.IsNullOrWhiteSpace(owner) || owner.Length > 128) throw new InvalidOperationException("MALFORMED_REQUEST: owner must be 1..128 characters.");
                operation = (string)request["operation"];
                if (string.IsNullOrWhiteSpace(operation) || operation.Length > 128) throw new InvalidOperationException("MALFORMED_REQUEST: operation is required.");
                JToken rawParams = request["params"];
                if (rawParams != null && rawParams.Type != JTokenType.Object) throw new InvalidOperationException("MALFORMED_REQUEST: params must be an object.");
                JObject args = rawParams as JObject ?? new JObject();
                activeRequest = id;
                if (RequiresLease(operation, args) && (DateTime.UtcNow >= leaseUntil || leaseOwner != owner))
                    throw new InvalidOperationException("LEASE_REQUIRED: acquire the write lease with the same owner first." +
                        (DateTime.UtcNow < leaseUntil ? " Held by " + leaseOwner + " until " + leaseUntil.ToString("o") + "." : ""));
                object data = await Dispatch(operation, args, owner);
                response = JObject.FromObject(new { requestId = id, sessionId = session, operation, owner, ok = true, finishedUtc = DateTime.UtcNow.ToString("o"), data });
            }
            catch (Exception e)
            {
                response = JObject.FromObject(new { requestId = id, sessionId = session, operation, owner, ok = false, finishedUtc = DateTime.UtcNow.ToString("o"), error = e.GetBaseException().Message });
            }
            finally
            {
                // Each step has its own guard so one failure never skips the next, and busy is always released.
                bool keepClaimed = false;
                try
                {
                    Guid safe;
                    if (response != null && Guid.TryParseExact(id, "N", out safe))
                    {
                        try { AtomicWrite(Path.Combine(root, "responses", id + ".json"), response.ToString(Formatting.None)); }
                        catch (Exception e) when (e is IOException || e is UnauthorizedAccessException)
                        {
                            keepClaimed = true;
                            Debug.LogWarning("[WARUDO Agent Bridge] Result persistence failed: " + e.Message);
                        }
                        try
                        {
                            AppendCommandLog(JsonConvert.SerializeObject(new
                            { requestId = id, sessionId = session, operation, owner, ok = (bool)response["ok"], utc = DateTime.UtcNow.ToString("o") }) + "\n");
                        }
                        catch (Exception e) when (e is IOException || e is UnauthorizedAccessException)
                        { Debug.LogWarning("[WARUDO Agent Bridge] Command log append failed: " + e.Message); }
                    }
                    // Without a written response, keep .claimed so RecoverInterruptedRequests can answer INTERRUPTED after a restart.
                    if (!keepClaimed)
                    {
                        try { File.Delete(claimed); }
                        catch (Exception e) when (e is IOException || e is UnauthorizedAccessException)
                        { Debug.LogWarning("[WARUDO Agent Bridge] Result persistence failed: could not delete " + claimed + ": " + e.Message); }
                    }
                }
                finally
                {
                    activeRequest = null;
                    busy = false;
                }
            }
        }

        // Maintenance only flags a rotation (it runs on a thread pool); the main thread rotates right before its next
        // append, so no line written in between is lost to a copy-then-truncate race.
        void AppendCommandLog(string line)
        {
            string log = Path.Combine(root, "commands.jsonl");
            if (commandLogRotationNeeded)
            {
                try
                {
                    // Move to a staging name first: if that fails (a tailer holds the file) the old commands.1.jsonl is untouched.
                    // A staging file left by an earlier failed rotation is finished instead of re-moving the log over it.
                    string rotated = Path.Combine(root, "commands.1.jsonl");
                    string staging = Path.Combine(root, "commands.rotating");
                    // The flag can be stale: Maintenance measured the log, this method rotated it on an earlier flag, then
                    // Maintenance set the flag again. Rotating that short log would overwrite the full history in commands.1.jsonl.
                    if (!File.Exists(staging) && File.Exists(log) && new FileInfo(log).Length > retention.CommandLogMaxMB * 1024 * 1024) File.Move(log, staging);
                    if (File.Exists(staging))
                    {
                        if (File.Exists(rotated)) File.Delete(rotated);
                        File.Move(staging, rotated);
                    }
                    commandLogRotationNeeded = false;
                }
                catch (Exception e) when (e is IOException || e is UnauthorizedAccessException)
                { Debug.LogWarning("[WARUDO Agent Bridge] Command log rotation failed, will retry: " + e.Message); }
            }
            File.AppendAllText(log, line, Utf8);
        }

        async UniTask<object> Dispatch(string op, JObject p, string owner)
        {
            switch (op)
            {
                case "status":
                case "lease.status":
                    return Status();
                case "lease.acquire":
                {
                    if (DateTime.UtcNow < leaseUntil && leaseOwner != owner) throw new InvalidOperationException("LEASE_BUSY: held by " + leaseOwner + " until " + leaseUntil.ToString("o"));
                    float seconds = (float?)p["seconds"] ?? 120;
                    if (float.IsNaN(seconds) || float.IsInfinity(seconds)) throw new ArgumentException("Lease seconds must be finite.");
                    leaseOwner = owner;
                    leaseUntil = DateTime.UtcNow.AddSeconds(Mathf.Clamp(seconds, 5, 600));
                    return Status();
                }
                case "lease.release":
                    if (DateTime.UtcNow < leaseUntil && leaseOwner != owner) throw new InvalidOperationException("LEASE_BUSY: the lease belongs to " + leaseOwner);
                    leaseUntil = DateTime.MinValue;
                    leaseOwner = null;
                    if (PointerActive) ReleasePointer("lease released").Forget();
                    return Status();
                case "runtime.logs":
                {
                    long after = (long?)p["after"] ?? 0;
                    int limit = Mathf.Clamp((int?)p["limit"] ?? 50, 1, 500);
                    lock (logLock)
                    {
                        var entries = logs.Where(l => (long)l["sequence"] > after).Take(limit).ToArray();
                        // When limit cut the list short, continue from the last entry returned, not the newest one.
                        return new { cursor = entries.Length == limit ? (long)entries[entries.Length - 1]["sequence"] : logSequence, entries };
                    }
                }
                case "scene.list":
                case "scene.get":
                case "scene.snapshot":
                case "scene.snapshots":
                case "scene.open":
                case "scene.restore":
                case "scene.save_as":
                    return await SceneOperation(op, p);
                case "asset.list":
                case "asset.types":
                case "asset.get":
                case "asset.fields":
                case "asset.patch":
                case "asset.add":
                case "asset.delete":
                case "asset.select":
                case "asset.transform":
                case "asset.enabled":
                case "asset.source":
                    return await AssetOperation(op, p);
                case "plugin.list":
                case "plugin.fields":
                case "plugin.patch":
                    return await PluginOperation(op, p);
                case "entity.trigger":
                    return EntityTrigger(p);
                case "resource.list":
                    return ResourceList(p);
                case "character.expressions":
                case "character.expression":
                case "character.blendshapes":
                case "character.blendshape":
                case "character.animation":
                case "character.ik.get":
                case "character.ik.set":
                    return await CharacterOperation(op, p, owner);
                case "character.pose.get":
                case "character.pose.set":
                case "character.pose.clear":
                case "character.pose.save":
                    return await PoseOperation(op, p);
                case "graph.list":
                case "graph.get":
                case "graph.enabled":
                case "node.fields":
                case "node.patch":
                case "node.flow":
                case "node.types":
                case "node.add":
                case "node.remove":
                    return GraphOperation(op, p);
                case "scene.press":
                    return ScenePress(p);
                case "camera.get":
                case "camera.capture":
                case "camera.pose":
                case "camera.orbit":
                case "camera.pan":
                case "camera.zoom":
                case "camera.restore":
                case "viewport.pick":
                    return await CameraOperation(op, p);
                case "screen.capture":
                    return await ScreenOperation(op, p);
                case "analysis.capture":
                    return await AnalysisCapture(p);
                case "render.isolate":
                    return await RenderIsolate(p);
                case "render.pass":
                    return await RenderPassCapture(p);
                case "character.shot":
                    return CharacterShot(p);
                case "hierarchy.list":
                case "object.get":
                case "object.magica":
                case "object.transform":
                case "object.active":
                case "component.get":
                case "component.patch":
                case "component.call":
                    return ObjectOperation(op, p);
                case "render.globals":
                    return RenderGlobals(p);
                case "input.key":
                    return SendKey(p);
                case "pointer.play":
                case "pointer.release":
                case "pointer.state":
                    return await PointerOperation(op, p, owner);
                case "ui.list":
                case "ui.at":
                case "ui.set_text":
                    return UiOperation(op, p);
                case "ui.language":
                    return UiLanguage(p, owner);
                case "ui.capture":
                    return await UiCapture(p);
                case "screen.diff":
                    return await ScreenDiff(p);
                case "screen.probe":
                    return await ScreenProbe(p);
                case "screen.sequence":
                    return await ScreenSequence(p);
                case "maintenance.cleanup":
                    return await RunMaintenance((bool?)p["dryRun"] ?? true);
                default:
                    throw new InvalidOperationException("UNKNOWN_OPERATION: " + op + ". Update the MCP server or the Playground runtime so both are the same version.");
            }
        }

        bool RequiresLease(string op, JObject p)
        {
            // Replacing an existing file is a change like any other: hold the lease for it.
            if (op == "character.pose.save" && (bool?)p["overwrite"] == true) return true;
            if (LeaseFreeOperations.Contains(op) || op.StartsWith("lease.", StringComparison.Ordinal)) return false;
            if (op == "viewport.pick" && (bool?)p["select"] == false) return false;
            return true;
        }

        // The key may end a longer name (access_token, accessToken, client_secret) and may be quoted ("token": "...").
        // Redacting a harmless value that happens to end in such a name is the cheaper mistake.
        // A quoted value runs to its closing quote past backslash escapes, so "a\"b" is hidden whole, not cut at \".
        // JSON logged inside a JSON string escapes its quotes ({"body":"{\"password\":\"a b\"}"}): the key may close
        // with \" and the value runs from \" to the \" that closes it. An escape of the inner string is doubled there
        // (\\\" is a quote in the value, \\\\ a backslash), so the value ends only at a \" that no \\ pair precedes.
        static readonly Regex SecretValue = new Regex(@"(?i)(token|password|passwd|secret|credential|api[_-]?key)(\\?[""']?\s*[:=]\s*)(\\""(?:\\\\(?:\\[\\""]|[^\\""])|\\[^\\""]|[^\\""])*\\""|""(?:[^""\\]|\\.)*""|'(?:[^'\\]|\\.)*'|\S+)", RegexOptions.Compiled);
        // Authorization and cookie values hold several words or pairs (Bearer x, a=1; b=2), so the rest of the line goes.
        // Inside logged JSON the key closes with \" and the value is the \"...\" after it (same escapes as SecretValue).
        static readonly Regex HeaderValue = new Regex(@"(?i)(?<![a-z0-9])(authorization|cookie)(\\?[""']?\s*[:=]\s*)(\\""(?:\\\\(?:\\[\\""]|[^\\""])|\\[^\\""]|[^\\""])*\\""|[^\r\n]*)", RegexOptions.Compiled);
        static readonly Regex BearerValue = new Regex(@"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+", RegexOptions.Compiled);

        static string Redact(string message)
        {
            // ReceiveLog keeps at most 4096 characters, so only the first 8192 are scanned: a plugin that logs a megabyte
            // costs the same as one that logs a line. Every character that survives was scanned.
            const int scanLimit = 8192;
            message = message ?? "";
            if (message.Length > scanLimit) message = message.Substring(0, scanLimit);
            // Bearer first: replacing "Authorization: Bearer" by key alone would hide the word Bearer and keep the token.
            string text = BearerValue.Replace(message, "Bearer REDACTED");
            text = HeaderValue.Replace(text, "$1$2REDACTED");
            return SecretValue.Replace(text, "$1$2REDACTED");
        }

        void ReceiveLog(string message, string trace, LogType kind)
        {
            message = Redact(message);
            message = Clip(message, 4096);
            lock (logLock)
            {
                logs.Enqueue(JObject.FromObject(new { sequence = ++logSequence, utc = DateTime.UtcNow.ToString("o"), level = kind.ToString(), message }));
                while (logs.Count > 2000) logs.Dequeue();
            }
        }

        // Field and property names that look like credentials are never read or written.
        static bool Sensitive(string value)
        {
            string lower = (value ?? "").ToLowerInvariant();
            return new[] { "token", "password", "secret", "authorization", "cookie", "credential", "api_key", "apikey" }.Any(lower.Contains);
        }

        // JObject.Parse turns ISO-looking strings into dates and back into "MM/dd/yyyy" text.
        // Every JSON file and request is read with that off, so strings stay exactly as sent.
        static JToken ParseJson(string text)
        {
            using (var reader = new JsonTextReader(new StringReader(text)) { DateParseHandling = DateParseHandling.None })
                return JToken.ReadFrom(reader);
        }

        static JObject ParseObject(string text)
        {
            return ParseJson(text) as JObject ?? throw new FormatException("Expected a JSON object.");
        }

        // UTF-8 without a BOM that writes U+FFFD for a lone UTF-16 surrogate (a request can carry one as an escape).
        // File.WriteAllText's default throws EncoderFallbackException there, an ArgumentException that skipped the
        // IOException handlers, so the response, the heartbeat or a snapshot was never written.
        static readonly System.Text.UTF8Encoding Utf8 = new System.Text.UTF8Encoding(false, false);

        // Shortens text without cutting a surrogate pair (emoji, rare CJK) in half.
        static string Clip(string text, int max)
        {
            if (text == null || text.Length <= max) return text;
            return text.Substring(0, char.IsHighSurrogate(text[max - 1]) ? max - 1 : max);
        }

        static void AtomicWrite(string path, string value)
        {
            string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(temporary, value, Utf8);
                if (File.Exists(path)) File.Replace(temporary, path, null); else File.Move(temporary, path);
            }
            finally
            {
                if (File.Exists(temporary)) File.Delete(temporary);
            }
        }

        static string Required(JObject p, string key)
        {
            string value = (string)p[key];
            if (string.IsNullOrWhiteSpace(value) || value.Length > 512) throw new ArgumentException(key + " is required.");
            return value;
        }

        static Vector3 Vector(JToken token)
        {
            if (!(token is JArray) || token.Count() != 3) throw new ArgumentException("Expected a 3-number vector.");
            float[] v = token.ToObject<float[]>();
            if (v.Any(x => float.IsNaN(x) || float.IsInfinity(x) || Mathf.Abs(x) > 100000)) throw new ArgumentException("Invalid vector.");
            return new Vector3(v[0], v[1], v[2]);
        }

        static float[] Wire(Vector3 value) { return new[] { value.x, value.y, value.z }; }
    }
}
