using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using UnityEngine;
using Warudo.Core;
using Warudo.Plugins.Core.Assets.Character;

namespace StudioRaming.WarudoAgentBridge
{
    // Keeps the bridge's own files bounded. Only files the bridge created are ever deleted.
    public sealed partial class AgentBridgePlugin
    {
        static volatile bool commandLogRotationNeeded;
        const string PosePreviewPrefix = "_AgentPose_";
        static readonly System.Text.RegularExpressions.Regex PosePreviewReference = new System.Text.RegularExpressions.Regex(@"_AgentPose_[0-9a-f]{8}_(?:[ab]|[0-9a-f]{8})\.anim", System.Text.RegularExpressions.RegexOptions.IgnoreCase);

        sealed class CleanupPlan
        {
            public string Root, AnimationsDir, ScenesDir;
            public RetentionPolicy Policy;
            public HashSet<string> Protected;
            public bool DryRun;
            // Main-thread snapshots (character id -> appliedUri, open scene character ids) for the
            // orphan pose state check, and the queue Clean hands its decisions back through.
            public Dictionary<Guid, string> PoseSnapshot = new Dictionary<Guid, string>();
            public HashSet<Guid> OpenSceneIds = new HashSet<Guid>();
            public bool OpenSceneKnown;
            public System.Collections.Concurrent.ConcurrentQueue<KeyValuePair<Guid, string>> OrphanDrops;
        }

        readonly System.Collections.Concurrent.ConcurrentQueue<KeyValuePair<Guid, string>> orphanPoseDrops = new System.Collections.Concurrent.ConcurrentQueue<KeyValuePair<Guid, string>>();

        void ScheduleMaintenance()
        {
            RefreshConfig();
            CleanupPlan plan = NewCleanupPlan(false);
            Task.Run(() =>
            {
                try { Clean(plan); }
                catch (Exception e) { Debug.LogWarning("[WARUDO Agent Bridge] Maintenance failed: " + e.Message); }
            });
        }

        // Clean reads every saved scene in full (400 MB over 311 scenes measured on a working PC, 1.3-1.6 s) and deletes
        // files, so it runs on the thread pool like the scheduled run; only the plan, which reads WARUDO state, is built here.
        async Cysharp.Threading.Tasks.UniTask<object> RunMaintenance(bool dryRun)
        {
            RefreshConfig();
            CleanupPlan plan = NewCleanupPlan(dryRun);
            return await Cysharp.Threading.Tasks.UniTask.RunOnThreadPool(() => Clean(plan));
        }

        CleanupPlan NewCleanupPlan(bool dryRun)
        {
            string animations = null, scenes = null;
            try
            {
                animations = Context.PersistentDataManager.GetFullPath("CharacterAnimations");
                scenes = Context.PersistentDataManager.GetFullPath("Scenes");
            }
            catch (Exception) { }
            var protectedFiles = new HashSet<string>(ActivePoseFiles().Select(SamePath), StringComparer.OrdinalIgnoreCase);
            var plan = new CleanupPlan { Root = root, AnimationsDir = animations, ScenesDir = scenes, Policy = retention, Protected = protectedFiles, DryRun = dryRun, OrphanDrops = orphanPoseDrops };
            // Snapshot for the orphan check. Pose state and the open scene belong to the main thread;
            // Clean only sees these copies and never reads or writes them live.
            foreach (var pair in poses) plan.PoseSnapshot[pair.Key] = pair.Value.AppliedUri;
            try
            {
                if (Context.OpenedScene != null)
                {
                    foreach (CharacterAsset c in Context.OpenedScene.GetAssets().Values.OfType<CharacterAsset>()) plan.OpenSceneIds.Add(c.Id);
                    plan.OpenSceneKnown = true;
                }
            }
            catch (Exception e) { Debug.LogWarning("[WARUDO Agent Bridge] Could not list scene characters for the pose state check: " + e.Message); }
            return plan;
        }

        // Applies the orphan decisions Clean made on the thread pool. Main thread only (OnUpdate).
        // A state is dropped only if its character is still out of the open scene and the entry is
        // unchanged since the snapshot; a pose_set in between keeps it.
        void ApplyOrphanPoseDrops()
        {
            if (orphanPoseDrops.IsEmpty) return;
            bool changed = false;
            KeyValuePair<Guid, string> drop;
            while (orphanPoseDrops.TryDequeue(out drop))
            {
                PoseState state;
                if (!poses.TryGetValue(drop.Key, out state) || state.AppliedUri != drop.Value) continue;
                try
                {
                    if (Context.OpenedScene == null || Context.OpenedScene.GetAssets().Values.OfType<CharacterAsset>().Any(c => c.Id == drop.Key)) continue;
                }
                catch (Exception) { continue; }
                poses.Remove(drop.Key);
                changed = true;
            }
            if (changed) SavePoseState();
        }

        // WARUDO's data paths use '/', FileInfo.FullName uses '\'. Compare paths only in this form.
        static string SamePath(string path)
        {
            return Path.GetFullPath(path).Replace(Path.AltDirectorySeparatorChar, Path.DirectorySeparatorChar);
        }

        static void AddPreviewReferences(string text, string animationsDir, HashSet<string> into)
        {
            foreach (System.Text.RegularExpressions.Match match in PosePreviewReference.Matches(text))
                into.Add(SamePath(Path.Combine(animationsDir, match.Value)));
        }

        // Preview clips that a saved scene or a bridge snapshot still names, for pose_clear and the legacy-preview
        // delete in pose_set (the same rule Clean applies to preview files). Returns null when a scene or snapshot
        // could not be read: then nothing may be deleted, since an unread file may name the clip. Runs on the thread pool.
        static HashSet<string> ReferencedPreviewFiles(string root, string scenesDir, string animationsDir)
        {
            var found = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                if (!string.IsNullOrEmpty(scenesDir) && Directory.Exists(scenesDir))
                    foreach (FileInfo scene in new DirectoryInfo(scenesDir).GetFiles("*.json", SearchOption.AllDirectories))
                        AddPreviewReferences(File.ReadAllText(scene.FullName), animationsDir, found);
                string snapshots = Path.Combine(root, "snapshots");
                if (Directory.Exists(snapshots))
                    foreach (FileInfo snapshot in new DirectoryInfo(snapshots).GetFiles("*.json"))
                    {
                        if (snapshot.Name.EndsWith(".meta.json", StringComparison.OrdinalIgnoreCase) || snapshot.Name.EndsWith(".plugin.json", StringComparison.OrdinalIgnoreCase)) continue;
                        AddPreviewReferences(File.ReadAllText(snapshot.FullName), animationsDir, found);
                    }
            }
            catch (IOException) { return null; }
            catch (UnauthorizedAccessException) { return null; }
            return found;
        }

        static object Clean(CleanupPlan plan)
        {
            DateTime now = DateTime.UtcNow;
            var report = new Dictionary<string, object>();
            var p = plan.Policy;

            report["responses"] = Delete(plan, Files(Path.Combine(plan.Root, "responses"), "*.json").Where(f => OlderThanHours(now, f.LastWriteTimeUtc, p.ResponsesHours)));

            var evidence = Files(Path.Combine(plan.Root, "evidence"), "*.png").OrderByDescending(f => f.LastWriteTimeUtc).ToList();
            report["evidence"] = Delete(plan, evidence.Where((f, index) => index >= p.EvidenceMaxFiles || OlderThanHours(now, f.LastWriteTimeUtc, p.EvidenceDays * 24)));

            // Snapshot files share a 32-hex id prefix: <id>.json, <id>.meta.json, <id>.saved-scene.json.
            var snapshotGroups = Files(Path.Combine(plan.Root, "snapshots"), "*.json")
                .GroupBy(f => f.Name.Length >= 32 ? f.Name.Substring(0, 32) : f.Name)
                .OrderByDescending(g => g.Max(f => f.LastWriteTimeUtc)).ToList();
            report["snapshots"] = Delete(plan, snapshotGroups.Skip(p.SnapshotsKeep)
                .Where(g => OlderThanHours(now, g.Max(f => f.LastWriteTimeUtc), p.SnapshotsDays * 24)).SelectMany(g => g));

            // One read per saved scene serves two checks: preview clips a scene still uses as its idle
            // animation are never deleted, and a pose state whose character is in neither the open
            // scene nor any saved scene is an orphan (Character.cs keeps it on purpose when a character
            // is deleted). Any read error means no orphan is reported at all, and no preview is deleted
            // either: a scene that could not be read may still use one. A missing Scenes folder is not a
            // read error, since then there is nothing to protect. Bridge snapshots protect previews too (below).
            bool wantPreviews = !string.IsNullOrEmpty(plan.AnimationsDir);
            var remaining = new HashSet<Guid>(plan.PoseSnapshot.Keys);
            remaining.ExceptWith(plan.OpenSceneIds);
            bool wantOrphans = plan.OpenSceneKnown && remaining.Count > 0 && !string.IsNullOrEmpty(plan.ScenesDir);
            bool scanned = true;
            bool referenceReadFailed = false;
            if ((wantPreviews || wantOrphans) && !string.IsNullOrEmpty(plan.ScenesDir))
            {
                FileInfo[] sceneFiles = new FileInfo[0];
                // AllDirectories: saved scenes may be filed in subfolders. A locked subfolder throws here.
                try { if (Directory.Exists(plan.ScenesDir)) sceneFiles = new DirectoryInfo(plan.ScenesDir).GetFiles("*.json", SearchOption.AllDirectories); else scanned = false; }
                catch (IOException) { scanned = false; referenceReadFailed = true; }
                catch (UnauthorizedAccessException) { scanned = false; referenceReadFailed = true; }
                foreach (FileInfo scene in sceneFiles)
                {
                    try
                    {
                        string text = File.ReadAllText(scene.FullName);
                        if (wantPreviews) AddPreviewReferences(text, plan.AnimationsDir, plan.Protected);
                        if (remaining.Count > 0)
                            remaining.RemoveWhere(id => text.IndexOf(id.ToString(), StringComparison.OrdinalIgnoreCase) >= 0);
                    }
                    catch (IOException) { scanned = false; referenceReadFailed = true; }
                    catch (UnauthorizedAccessException) { scanned = false; referenceReadFailed = true; }
                }
            }
            // Preview files past PosePreviewHours that no saved scene protects. A bridge snapshot can
            // still name one of them, so the snapshot pass below checks these candidates too.
            var previewCandidates = new List<FileInfo>();
            if (wantPreviews && !referenceReadFailed)
                previewCandidates = Files(plan.AnimationsDir, PosePreviewPrefix + "*")
                    .Where(f => !plan.Protected.Contains(SamePath(StripBundle(f.FullName))) && OlderThanHours(now, f.LastWriteTimeUtc, p.PosePreviewHours)).ToList();
            bool OrphansPending() { return wantOrphans && scanned && remaining.Count > 0; }
            bool PreviewsPending() { return previewCandidates.Any(f => !plan.Protected.Contains(SamePath(StripBundle(f.FullName)))); }

            // A character that only exists in a bridge scene snapshot (before-open, before-restore) can
            // come back through scene.restore, so snapshot bodies count as references too, and a snapshot
            // can name a preview slot as a character's idle. They are large, so one pass reads them only
            // while an orphan id or a preview candidate still needs a reference, and stops once neither does.
            if (!referenceReadFailed && (OrphansPending() || PreviewsPending()))
            {
                string snapshots = Path.Combine(plan.Root, "snapshots");
                try
                {
                    if (Directory.Exists(snapshots))
                        foreach (FileInfo snapshot in new DirectoryInfo(snapshots).GetFiles("*.json"))
                        {
                            if (snapshot.Name.EndsWith(".meta.json", StringComparison.OrdinalIgnoreCase) || snapshot.Name.EndsWith(".plugin.json", StringComparison.OrdinalIgnoreCase)) continue;
                            string text = File.ReadAllText(snapshot.FullName);
                            if (wantPreviews) AddPreviewReferences(text, plan.AnimationsDir, plan.Protected);
                            remaining.RemoveWhere(id => text.IndexOf(id.ToString(), StringComparison.OrdinalIgnoreCase) >= 0);
                            if (!OrphansPending() && !PreviewsPending()) break;
                        }
                }
                catch (IOException) { scanned = false; referenceReadFailed = true; }
                catch (UnauthorizedAccessException) { scanned = false; referenceReadFailed = true; }
            }
            var orphans = new List<string>();
            if (wantOrphans && scanned)
            {
                foreach (Guid id in remaining)
                {
                    orphans.Add(id.ToString());
                    // The drop is applied on the main thread. Its slot files stay protected in this run
                    // (the protected set was built before the decision) and are deleted by the next one.
                    if (!plan.DryRun && plan.OrphanDrops != null) plan.OrphanDrops.Enqueue(new KeyValuePair<Guid, string>(id, plan.PoseSnapshot[id]));
                }
            }
            report["orphanPoseStates"] = orphans;
            if (wantPreviews && referenceReadFailed)
                report["posePreviews"] = new { skipped = "REFERENCE_SCAN_FAILED: a saved scene or bridge snapshot could not be read, so no preview was deleted" };
            else if (wantPreviews)
                report["posePreviews"] = Delete(plan, Files(plan.AnimationsDir, PosePreviewPrefix + "*")
                    .Where(f => !plan.Protected.Contains(SamePath(StripBundle(f.FullName))) && OlderThanHours(now, f.LastWriteTimeUtc, p.PosePreviewHours)));

            report["temporary"] = Delete(plan, new[] { "requests", "responses", "evidence", "snapshots" }
                .SelectMany(sub => Files(Path.Combine(plan.Root, sub), "*.tmp").Concat(Files(Path.Combine(plan.Root, sub), "*.withdrawn")))
                .Where(f => now - f.LastWriteTimeUtc > TimeSpan.FromHours(1)));

            string log = Path.Combine(plan.Root, "commands.jsonl");
            bool rotated = false;
            long logBytes = 0;
            // The main thread may move commands.jsonl away between the check and the read; a vanished file needs no rotation.
            try { logBytes = new FileInfo(log).Length; }
            catch (FileNotFoundException) { }
            if (logBytes > p.CommandLogMaxMB * 1024 * 1024)
            {
                rotated = true;
                // The main thread rotates before its next commands.jsonl append; rotating here would race its writes.
                if (!plan.DryRun) commandLogRotationNeeded = true;
            }
            report["commandLogRotationScheduled"] = rotated;
            report["dryRun"] = plan.DryRun;
            return report;
        }

        // Retention values come from config.json, where a huge number or Infinity means "keep". TimeSpan.FromDays
        // overflows past about 10.6 million days and the exception stopped every cleanup step after it, so ages are
        // compared as doubles and never turned into a TimeSpan.
        static bool OlderThanHours(DateTime now, DateTime written, double hours)
        {
            return (now - written).TotalHours > hours;
        }

        static string StripBundle(string path)
        {
            return path.EndsWith(".bundle", StringComparison.OrdinalIgnoreCase) ? path.Substring(0, path.Length - ".bundle".Length) : path;
        }

        static IEnumerable<FileInfo> Files(string dir, string pattern)
        {
            if (!Directory.Exists(dir)) return Enumerable.Empty<FileInfo>();
            try { return new DirectoryInfo(dir).GetFiles(pattern); }
            catch (IOException) { return Enumerable.Empty<FileInfo>(); }
        }

        // A dry run also names what it would delete (first 50), so an agent can check before cleaning.
        static object Delete(CleanupPlan plan, IEnumerable<FileInfo> files)
        {
            int count = 0;
            long bytes = 0;
            var names = new List<string>();
            foreach (FileInfo file in files.ToList())
            {
                try
                {
                    long length = file.Length;
                    if (!plan.DryRun) file.Delete();
                    count++;
                    bytes += length;
                    if (plan.DryRun && names.Count < 50) names.Add(file.Name);
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
            if (plan.DryRun) return new { files = count, bytes, names };
            return new { files = count, bytes };
        }
    }
}
