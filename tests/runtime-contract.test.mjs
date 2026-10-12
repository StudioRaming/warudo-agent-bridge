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

// A scene that could not be read may still use a preview, so no preview is deleted in that case.
test("a failed saved-scene read skips preview deletion", () => {
  assert.match(maintenance, /if \(wantPreviews && sceneReadFailed\)\s*\n\s*report\["posePreviews"\] = new \{ skipped = /);
  assert.match(maintenance, /catch \(IOException\) \{ scanned = false; sceneReadFailed = true; \}/);
  assert.match(maintenance, /catch \(UnauthorizedAccessException\) \{ scanned = false; sceneReadFailed = true; \}/);
});
