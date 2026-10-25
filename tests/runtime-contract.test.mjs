import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const runtime = join(dirname(fileURLToPath(import.meta.url)), "..", "runtime");
const maintenance = readFileSync(join(runtime, "AgentBridgePlugin.Maintenance.cs"), "utf8");
const pose = readFileSync(join(runtime, "AgentBridgePlugin.Pose.cs"), "utf8");

// The C# runtime has no test harness, so the cleanup's scene-protection regex is pinned here
// against the slot names Pose.cs really writes.
function referenceRegex() {
  const match = /PosePreviewReference = new [\w.]*Regex\(@"([^"]+)"(?:,\s*[\w.]*RegexOptions\.(IgnoreCase))?\)/.exec(maintenance);
  assert.ok(match, "PosePreviewReference not found in Maintenance.cs");
  return new RegExp(match[1], match[2] ? "i" : "");
}

function slotSuffixes() {
  const body = /string\[\] PoseSlotFiles\([^)]*\)\s*\{([\s\S]*?)\n\s{8}\}/.exec(pose);
  assert.ok(body, "PoseSlotFiles not found in Pose.cs");
  const suffixes = [...body[1].matchAll(/stem \+ "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(suffixes.length > 0, "no slot suffixes found in PoseSlotFiles");
  return suffixes;
}

test("scene-protection regex matches every preview slot name", () => {
  const re = referenceRegex();
  assert.deepEqual(slotSuffixes().sort(), ["a.anim", "b.anim"]);
  for (const suffix of slotSuffixes()) assert.ok(re.test(`_AgentPose_b90d14d1_${suffix}`), suffix);
  assert.ok(re.test("_AgentPose_b90d14d1_0123abcd.anim"), "legacy 0.1 name");
  assert.ok(re.test("_AGENTPOSE_B90D14D1_A.ANIM"), "case-insensitive, like the cleanup's file pattern");
  assert.ok(!re.test("MyPose.anim"));
  assert.ok(!re.test("_AgentPose_b90d14d1_c.anim"));
});

// Saved scenes may sit in subfolders of Scenes; a non-recursive listing would miss them, drop their
// characters' pose state as orphans and leave their slot files unprotected.
test("every saved-scene listing in Maintenance.cs includes subfolders", () => {
  const lines = maintenance.split("\n").filter((line) => /\b(GetFiles|EnumerateFiles)\(/.test(line) && /scene/i.test(line));
  assert.ok(lines.length > 0, "no saved-scene listing found in Maintenance.cs");
  for (const line of lines) assert.match(line, /SearchOption\.AllDirectories/, line.trim());
});

// While the idle from before the pose is unknown or gone, the pose keeps playing from its slot file. Dropping
// the pose state there would leave that clip unprotected from cleanup, so this branch must return first.
test("pose_clear keeps the pose state when the earlier idle is unknown or gone", () => {
  const branch = pose.indexOf("!AnimationExists(restore)");
  assert.ok(branch >= 0, "unknown-idle branch not found in Pose.cs");
  const removal = pose.indexOf("poses.Remove(c.Id)", branch);
  assert.ok(removal > branch, "poses.Remove after the unknown-idle branch not found in Pose.cs");
  const body = pose.slice(branch, removal);
  assert.match(body, /return new \{ character = c\.Name, cleared = false,/);
});

// Snapshots are taken before scene.open and scene.restore, so a snapshot can still name a preview slot
// as a character's idle. Its body must protect that slot, or cleanup deletes a file a restore brings back.
test("the snapshot-body loop protects preview slots as well as character ids", () => {
  const listing = maintenance.indexOf('new DirectoryInfo(snapshots).GetFiles("*.json")');
  assert.ok(listing >= 0, "snapshot listing not found in Maintenance.cs");
  const loopEnd = maintenance.indexOf("catch (IOException)", listing);
  assert.ok(loopEnd > listing, "snapshot loop end not found in Maintenance.cs");
  const loop = maintenance.slice(listing, loopEnd);
  assert.match(loop, /PosePreviewReference\.Matches/);
  assert.match(loop, /plan\.Protected\.Add/);
});

// A scene or snapshot that could not be read may still use a preview, so no preview is deleted in that case.
test("a failed saved-scene or snapshot read skips preview deletion", () => {
  assert.match(maintenance, /if \(wantPreviews && referenceReadFailed\)\s*\n\s*report\["posePreviews"\] = new \{ skipped = "REFERENCE_SCAN_FAILED: a saved scene or bridge snapshot/);
  assert.match(maintenance, /catch \(IOException\) \{ scanned = false; referenceReadFailed = true; \}/);
  assert.match(maintenance, /catch \(UnauthorizedAccessException\) \{ scanned = false; referenceReadFailed = true; \}/);
});
