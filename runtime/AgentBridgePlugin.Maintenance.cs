using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using UnityEngine;
using Warudo.Core;

namespace StudioRaming.WarudoAgentBridge
{
    // Keeps the bridge's own files bounded. Only files the bridge created are ever deleted.
    public sealed partial class AgentBridgePlugin
    {
        static volatile bool commandLogRotationNeeded;
        const string PosePreviewPrefix = "_AgentPose_";
        static readonly System.Text.RegularExpressions.Regex PosePreviewReference = new System.Text.RegularExpressions.Regex(@"_AgentPose_[0-9a-f]{8}_[0-9a-f]{8}\.anim");

        sealed class CleanupPlan
        {
            public string Root, AnimationsDir, ScenesDir;
            public RetentionPolicy Policy;
            public HashSet<string> Protected;
            public bool DryRun;
        }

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
            return new CleanupPlan { Root = root, AnimationsDir = animations, ScenesDir = scenes, Policy = retention, Protected = protectedFiles, DryRun = dryRun };
        }

        // WARUDO's data paths use '/', FileInfo.FullName uses '\'. Compare paths only in this form.
        static string SamePath(string path)
        {
            return Path.GetFullPath(path).Replace(Path.AltDirectorySeparatorChar, Path.DirectorySeparatorChar);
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

            if (!string.IsNullOrEmpty(plan.AnimationsDir))
            {
                // A saved scene may still use a preview pose as its idle animation; never delete those.
                foreach (FileInfo scene in Files(plan.ScenesDir, "*.json"))
                {
                    try
                    {
                        foreach (System.Text.RegularExpressions.Match match in PosePreviewReference.Matches(File.ReadAllText(scene.FullName)))
                            plan.Protected.Add(SamePath(Path.Combine(plan.AnimationsDir, match.Value)));
                    }
                    catch (IOException) { }
                }
                report["posePreviews"] = Delete(plan, Files(plan.AnimationsDir, PosePreviewPrefix + "*")
                    .Where(f => !plan.Protected.Contains(SamePath(StripBundle(f.FullName))) && OlderThanHours(now, f.LastWriteTimeUtc, p.PosePreviewHours)));
            }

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
