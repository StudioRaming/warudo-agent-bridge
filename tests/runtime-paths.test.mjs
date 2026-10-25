import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTemp } from './helpers/temp.mjs';

const pose = fs.readFileSync(new URL('../runtime/AgentBridgePlugin.Pose.cs', import.meta.url), 'utf8');
const character = fs.readFileSync(new URL('../runtime/AgentBridgePlugin.Character.cs', import.meta.url), 'utf8');

// Compiles the runtime's own path checks with .NET through PowerShell, so the test runs the exact source
// WARUDO compiles, with the same System.IO path rules, without WARUDO.
function runChecks(calls) {
  const methods = [
    pose.match(/static bool IsLocalDrivePath\(string path\)\s*\{[\s\S]*?\n {8}\}/),
    character.match(/static string ContainedFile\(string folder, string relative\)\s*\{[\s\S]*?\n {8}\}/),
  ];
  assert.ok(methods.every(Boolean), 'IsLocalDrivePath or ContainedFile was not found in the runtime source');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-paths-'));
  try {
    const source = path.join(dir, 'Paths.cs');
    const input = path.join(dir, 'input.json');
    fs.writeFileSync(source, [
      'using System;',
      'using System.IO;',
      'public static class BridgePaths {',
      ...methods.map((m) => m[0]),
      'public static object Run(string kind, string a, string b) { return kind == "drive" ? (object)IsLocalDrivePath(a) : ContainedFile(a, b); }',
      '}',
      '',
    ].join('\n'));
    fs.writeFileSync(input, JSON.stringify(calls));
    const script = [
      `Add-Type -Path '${source.replace(/'/g, "''")}'`,
      `$calls = Get-Content -Raw -Encoding UTF8 '${input.replace(/'/g, "''")}' | ConvertFrom-Json`,
      '$out = @($calls | ForEach-Object { ,@([BridgePaths]::Run($_.kind, $_.a, $_.b)) })',
      '[Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject $out))',
    ].join('; ');
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8' });
    return JSON.parse(output.trim().split(/\r?\n/).pop()).map((row) => (Array.isArray(row) ? row[0] : row));
  } finally {
    removeTemp(dir);
  }
}

const windowsOnly = { skip: process.platform !== 'win32' && 'needs Windows PowerShell to compile the C# source' };

test('character.pose.save only writes to a drive-letter path, never a UNC, device path or alternate data stream', windowsOnly, () => {
  const allowed = ['C:\\Users\\me\\Pose.anim', 'd:/clips/Pose.anim'];
  // Before the fix Path.IsPathRooted let these through, and Directory.Exists on a UNC folder contacts the host.
  const refused = [
    '\\\\attacker.example\\share\\Pose.anim',
    '//attacker.example/share/Pose.anim',
    '\\\\?\\C:\\Pose.anim',
    '\\\\.\\C:\\Pose.anim',
    'C:\\notes.txt:hidden.anim',
    'C:Pose.anim',
    '\\Pose.anim',
    'clips\\Pose.anim',
    '1:\\Pose.anim',
  ];
  const out = runChecks([...allowed, ...refused].map((a) => ({ kind: 'drive', a, b: '' })));
  assert.deepEqual(out, [...allowed.map(() => true), ...refused.map(() => false)]);
});

test('a character-animation data URI stays inside the CharacterAnimations folder', windowsOnly, () => {
  const folder = path.join(os.tmpdir(), 'wab-anim-root', 'CharacterAnimations');
  const inside = ['Pose.anim', 'Sub/Pose 2.anim'];
  // Before the fix ResolveAnimation accepted any URI with the data prefix and handed it to WARUDO's loader.
  const outside = ['../Secrets/x.anim', '..\\x.anim', 'Sub/../../x.anim', 'C:/Windows/x.anim', '/x.anim', '//attacker.example/share/x.anim',
    'Sub//x.anim', 'Pose.anim:stream', ''];
  const out = runChecks([...inside, ...outside].map((b) => ({ kind: 'contained', a: folder, b })));
  assert.deepEqual(out.slice(0, inside.length), inside.map((relative) => path.join(folder, ...relative.split('/'))));
  assert.deepEqual(out.slice(inside.length), outside.map(() => null));
});
