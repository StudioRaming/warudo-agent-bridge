import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const character = fs.readFileSync(new URL('../runtime/AgentBridgePlugin.Character.cs', import.meta.url), 'utf8');

// A scene opened from WARUDO's own UI destroys the character assets without the bridge seeing it (CharacterAsset.OnDestroy
// clears its override providers), and the reopened scene can bring a new instance with the same id. A hold keyed only by id
// was then reported as applied while nothing drove the model. Compiled with Windows PowerShell's .NET Framework.
test('a blendshape hold belongs to the character instance it was registered on and ends cleanly after a model reload', { skip: process.platform !== 'win32' && 'needs Windows PowerShell to compile the C# source' }, async () => {
  const pieces = [
    character.match(/ {8}struct HeldWeight\s*\{[\s\S]*?\n {8}\}/),
    character.match(/ {8}sealed class BlendShapeOverride : IBlendShapeEntry\s*\{[\s\S]*?\n {8}\}/),
    character.match(/ {8}sealed class BlendShapeOverrides : IBlendShapeEntryProvider\s*\{[\s\S]*?\n {8}\}/),
    character.match(/ {8}readonly Dictionary<Guid, BlendShapeOverrides> blendShapeOverrides = [^;]+;/),
    character.match(/ {8}void ReleaseCharacterOverrides\(\)\s*\{[\s\S]*?\n {8}\}/),
    character.match(/ {8}static void PutBack\([\s\S]*?\n {8}\}/),
    character.match(/ {8}BlendShapeOverrides HeldOverrides\(CharacterAsset c\)\s*\{[\s\S]*?\n {8}\}/),
  ];
  assert.ok(pieces.every(Boolean), 'a blendshape override piece was not found in runtime/AgentBridgePlugin.Character.cs');
  // Every other read goes through HeldOverrides, so neither the list nor a new hold can pick up a stale entry.
  assert.equal(character.match(/blendShapeOverrides\.TryGetValue/g).length, 1);
  // Holds are released on every scene change, including one made from WARUDO's own menu.
  assert.match(character, /override void OnSceneUnloaded\(Scene scene\)\s*\{[^}]*ForgetCharacterState\(\);/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-blendshape-'));
  try {
    const source = path.join(dir, 'BlendShapeOwner.cs');
    fs.writeFileSync(source, [
      '#pragma warning disable 649', // Add-Type fails on warnings; this slice never assigns BlendShapeOverride.Mesh
      'using System; using System.Collections.Generic; using System.Linq;',
      'public static class Debug { public static int Warnings; public static void LogWarning(string message) { Warnings++; } }',
      'public interface IBlendShapeEntry { }',
      'public interface IBlendShapeEntryProvider { IEnumerable<IBlendShapeEntry> ProvideBlendShapeEntries(); }',
      'public class Mesh { public string[] Shapes = new string[0]; public int GetBlendShapeIndex(string shape) { return Array.IndexOf(Shapes, shape); } }',
      'public class SkinnedMeshRenderer {',
      '  public Mesh sharedMesh = new Mesh(); public float[] Weights = new float[4];',
      '  public void SetBlendShapeWeight(int index, float weight) { Weights[index] = weight; }',
      '}',
      'public class CharacterAsset {',
      '  public Guid Id; public SkinnedMeshRenderer Body; public readonly List<IBlendShapeEntryProvider> Providers = new List<IBlendShapeEntryProvider>();',
      '  public void AddOverrideBlendShapeEntryProvider(IBlendShapeEntryProvider p) { Providers.Add(p); }',
      '  public void RemoveOverrideBlendShapeEntryProvider(IBlendShapeEntryProvider p) { Providers.Remove(p); }',
      '}',
      'public class Holds {',
      '  static SkinnedMeshRenderer MeshRendererOf(CharacterAsset c, string key) { return key == "Body" ? c.Body : null; }',
      ...pieces.map((piece) => piece[0]),
      '  public static string Run() {',
      '    var holds = new Holds(); var id = Guid.NewGuid(); var renderer = new SkinnedMeshRenderer();',
      '    var old = new CharacterAsset { Id = id };',
      '    var held = new BlendShapeOverrides { Owner = old };',
      '    held.Entries["*/Smile"] = new BlendShapeOverride { Shape = "Smile", Value = 1, Before = new List<HeldWeight> { new HeldWeight { Renderer = renderer, Index = 2, Weight = 0.25f } } };',
      '    holds.blendShapeOverrides[id] = held; old.AddOverrideBlendShapeEntryProvider(held);',
      '    bool same = holds.HeldOverrides(old) == held;',
      '    var reopened = new CharacterAsset { Id = id };', // same id, new instance
      '    bool stale = holds.HeldOverrides(reopened) == null;',
      '    string state = same + "/" + stale + "/" + holds.blendShapeOverrides.Count + "/" + old.Providers.Count + "/" + renderer.Weights[2];',
      '    var next = new BlendShapeOverrides { Owner = reopened };',
      '    holds.blendShapeOverrides[id] = next; reopened.AddOverrideBlendShapeEntryProvider(next);',
      // A model reload destroyed the renderer the hold recorded (null here); the shape sits at index 2 on the new model.
      '    var reloaded = new CharacterAsset { Id = Guid.NewGuid(), Body = new SkinnedMeshRenderer() };',
      '    reloaded.Body.sharedMesh.Shapes = new[] { "Blink", "Angry", "Smile" };',
      '    var kept = new BlendShapeOverrides { Owner = reloaded };',
      '    kept.Entries["Body/Smile"] = new BlendShapeOverride { Mesh = "Body", Shape = "Smile", Value = 1, Before = new List<HeldWeight> { new HeldWeight { Renderer = null, Mesh = "Body", Shape = "Smile", Index = 7, Weight = 0.5f } } };',
      // A hold whose release throws (no owner here) is logged and skipped; the holds after it are still released.
      '    holds.blendShapeOverrides[Guid.NewGuid()] = new BlendShapeOverrides();',
      '    holds.blendShapeOverrides[reloaded.Id] = kept; reloaded.AddOverrideBlendShapeEntryProvider(kept);',
      '    holds.ReleaseCharacterOverrides();',
      '    return state + "|" + reopened.Providers.Count + "/" + reloaded.Providers.Count + "/" + holds.blendShapeOverrides.Count + "/" + reloaded.Body.Weights[2] + "/" + Debug.Warnings;',
      '  }',
      '}',
      '',
    ].join('\n'));
    const script = [
      `Add-Type -Path '${source.replace(/'/g, "''")}'`,
      '[Console]::Out.WriteLine([Holds]::Run())',
    ].join('; ');
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8' });
    const [stale, released] = output.trim().split(/\r?\n/).pop().split('|');
    // The registering instance keeps its hold; a new instance with the same id drops the stale one, unregisters it
    // from the old instance and puts the held renderer weight back.
    assert.equal(stale, 'True/True/0/0/0.25');
    // Release unregisters each hold from the instance it was registered on, and a weight whose renderer a model
    // reload destroyed is put back on the new model's renderer, at the shape's index there. The hold that threw
    // is logged once and the dictionary still ends empty.
    assert.equal(released, '0/0/0/0.5/1');
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
