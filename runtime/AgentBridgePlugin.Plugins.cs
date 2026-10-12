using System;
using System.IO;
using System.Linq;
using Cysharp.Threading.Tasks;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Warudo.Core;
using Warudo.Core.Plugins;

namespace StudioRaming.WarudoAgentBridge
{
    // WARUDO's Settings tab is the data inputs of plugin entities (PluginManager.GetPlugins()), the same
    // kind of entity as assets and nodes, so the shared field read/patch code applies unchanged.
    public sealed partial class AgentBridgePlugin
    {
        // Plugin operations themselves need no open scene; only an asset-typed field value is resolved against one (NO_SCENE otherwise).
        const string PluginRestartNote = "WARUDO exposes no restart signal for plugin data inputs (PluginLoadChangeResult.requiresRestart " +
            "only covers enabling or disabling a plugin mod), so restartReported is always false. Read the state back, or check the " +
            "renderingPipeline before/after, to see whether the change took effect live.";

        Plugin PluginByRef(JObject p)
        {
            string key = Required(p, "pluginId").Trim();
            var plugins = Context.PluginManager.GetPlugins();
            Guid entityId;
            Plugin plugin = Context.PluginManager.GetPlugin(key) ??
                (Guid.TryParse(key, out entityId) ? plugins.FirstOrDefault(it => it.Id == entityId) : null) ??
                plugins.FirstOrDefault(it => string.Equals(it.PluginId, key, StringComparison.OrdinalIgnoreCase));
            if (plugin == null) throw new ArgumentException("PLUGIN_NOT_FOUND: no loaded plugin has type id or entity id '" + key + "'. List them with warudo_plugin_list.");
            return plugin;
        }

        object DescribePlugin(Plugin plugin)
        {
            PluginType type = plugin.Type.PluginType;
            return new
            {
                pluginId = type.id, entityId = plugin.Id.ToString(), name = type.name, version = type.version, author = type.author,
                description = type.description,
                fieldCount = plugin.DataInputPortCollection.GetPorts().Values.Count(port => !port.Properties.alwaysHidden),
                triggerCount = plugin.TriggerPortCollection.GetPorts().Values.Count(t => !t.Properties.alwaysHidden)
            };
        }

        // A before value is restorable when ConvertFieldValue (side-effect free) turns the reported value back into a value, and a string
        // was not redacted or truncated on the way out (ConvertFieldValue would accept "REDACTED" as a plain string).
        // Only SafeFieldType fields reach a patch, so lists and structured data (placeholders) cannot appear here.
        bool CanRestore(Plugin plugin, string path, object raw, JToken shown)
        {
            if (raw is string && (string)raw != (string)shown) return false;
            try
            {
                string key;
                ConvertFieldValue(shown, OwnerOf(plugin, path, out key).GetDataInputPort(key).Type);
                return true;
            }
            catch (Exception) { return false; }
        }

        async UniTask<object> PluginOperation(string op, JObject p)
        {
            if (op == "plugin.list")
            {
                string query = ((string)p["query"] ?? "").Trim();
                return Context.PluginManager.GetPlugins().Where(it =>
                {
                    PluginType type = it.Type.PluginType;
                    return query.Length == 0 || new[] { type.id, type.name, type.author, it.Id.ToString() }
                        .Any(value => (value ?? "").IndexOf(query, StringComparison.OrdinalIgnoreCase) >= 0);
                }).Select(DescribePlugin).ToArray();
            }
            Plugin plugin = PluginByRef(p);
            object header = DescribePlugin(plugin);
            if (op == "plugin.fields") return EntityFields(plugin, p, header);
            if (op != "plugin.patch") throw new ArgumentException("Unsupported plugin operation: " + op);

            string pipelineBefore = Context.RenderingPipelineManager.CurrentPipeline.ToString();
            // Persist exactly as WARUDO's Settings tab does (PluginManager.SavePluginData, which writes
            // Plugins/Data/<id>.json), so the value survives a restart.
            // Scene snapshots do not cover plugin values, so keep the before values on disk (same 32-hex id prefix as scene snapshots,
            // so snapshot cleanup treats it as one group) and return them as a ready-to-send restore. Values that cannot be passed
            // back (redacted or truncated strings, out-of-range numbers, assets with no open scene) are never written or returned as restorable values; they are listed in the top-level unrestorable key instead.
            string pluginId = plugin.Type.PluginType.id;
            string recordName = activeRequest.Replace("-", "") + ".plugin.json";
            var restorable = new JObject();
            var unrestorable = new JArray();
            JObject result = JObject.FromObject(EntityPatch(plugin, p["fields"] as JObject, header, () => Context.PluginManager.SavePluginData(plugin),
                (before, raw) =>
                {
                    // Overwriting a value the reply cannot show destroys it for good, so refuse unless the caller opts in. Nothing has changed yet.
                    var hidden = before.Properties().Where(property => raw[property.Name] is string && (string)raw[property.Name] != (string)property.Value).Select(property => property.Name).ToArray();
                    if (hidden.Length > 0 && (bool?)p["allowUnrestorable"] != true)
                        throw new InvalidOperationException("UNRESTORABLE: " + string.Join(", ", hidden) +
                            " hold a value the reply cannot show (redacted or truncated); pass allowUnrestorable: true to overwrite anyway");
                    foreach (var property in before.Properties())
                    {
                        if (!CanRestore(plugin, property.Name, raw[property.Name], property.Value)) unrestorable.Add(property.Name);
                        else restorable[property.Name] = property.Value.DeepClone();
                    }
                    AtomicWrite(Path.Combine(root, "snapshots", recordName),
                        JsonConvert.SerializeObject(new { pluginId, before = restorable, unrestorable, utc = DateTime.UtcNow.ToString("o"), owner = leaseOwner }));
                }));
            // restore is exactly a valid warudo_plugin_patch input ({ pluginId, fields, allowUnrestorable? }); everything else is a top-level reply key.
            result["restoreRecord"] = "runtime/snapshots/" + recordName;
            if (unrestorable.Count > 0) result["unrestorable"] = unrestorable;
            if (restorable.Count > 0)
            {
                var restore = new JObject { ["pluginId"] = pluginId, ["fields"] = restorable };
                // A restore overwrites the value this call just wrote. If that value is a string the reply cannot show (truncated or redacted),
                // the restore would be refused as UNRESTORABLE by its own reverse check, so it opts in: the value it destroys is the caller's own.
                var after = (JObject)result["after"];
                foreach (var property in restorable.Properties())
                {
                    string key;
                    object nowRaw = OwnerOf(plugin, property.Name, out key).GetDataInput(key);
                    if (nowRaw is string && (string)nowRaw != (string)after[property.Name]) { restore["allowUnrestorable"] = true; break; }
                }
                result["restore"] = restore;
            }
            if ((bool?)result["persisted"] != true) result["warning"] = "PERSIST_FAILED: live value changed but not saved; it reverts on restart";
            // Watchers such as NiloToon's Enabled switch the render pipeline; give them a frame before reading it back.
            await UniTask.Yield();
            result["renderingPipeline"] = JObject.FromObject(new { before = pipelineBefore, after = Context.RenderingPipelineManager.CurrentPipeline.ToString() });
            if ((bool?)result["persisted"] == true) result["persistedTo"] = "Plugins/Data/" + plugin.PluginId + ".json";
            result["restartReported"] = false;
            result["restartNote"] = PluginRestartNote;
            return result;
        }
    }
}
