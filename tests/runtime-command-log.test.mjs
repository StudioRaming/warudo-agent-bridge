import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const core = fs.readFileSync(new URL('../runtime/AgentBridgePlugin.cs', import.meta.url), 'utf8');

// Maintenance runs on a thread pool and only raises a flag; the main thread rotates commands.jsonl before its next
// append. A flag raised from a size measured before an earlier rotation is stale and must not move a short log over
// the full history in commands.1.jsonl. Compiled with Windows PowerShell's .NET Framework (same BCL source as Mono).
test('command log rotates only while commands.jsonl is still over the limit', { skip: process.platform !== 'win32' && 'needs Windows PowerShell to compile the C# source' }, async () => {
  const pieces = [
    core.match(/ {8}static readonly System\.Text\.UTF8Encoding Utf8 = [^;]+;/),
    core.match(/ {8}void AppendCommandLog\(string line\)\s*\{[\s\S]*?\n {8}\}/),
  ];
  assert.ok(pieces.every(Boolean), 'Utf8 or AppendCommandLog was not found in runtime/AgentBridgePlugin.cs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-cmdlog-'));
  try {
    const source = path.join(dir, 'CommandLog.cs');
    fs.writeFileSync(source, [
      'using System; using System.IO;',
      'public static class Debug { public static void LogWarning(string message) { } }',
      'public class RetentionPolicy { public double CommandLogMaxMB = 5; }',
      'public class BridgeLog {',
      '  string root;',
      '  RetentionPolicy retention = new RetentionPolicy();',
      '  static volatile bool commandLogRotationNeeded;',
      // Windows PowerShell's Add-Type compiles C# 5, which has no exception filters; these runs throw no other exception.
      ...pieces.map((piece) => piece[0].replace(/ when \([^)]*\)/g, '')),
      '  public static string Run(string dir) {',
      '    var bridge = new BridgeLog { root = dir };',
      '    bridge.retention.CommandLogMaxMB = 100.0 / (1024 * 1024);', // 100 bytes
      '    string log = Path.Combine(dir, "commands.jsonl"), archive = Path.Combine(dir, "commands.1.jsonl");',
      '    File.WriteAllText(archive, "history");',
      '    File.WriteAllText(log, "short;");',
      '    commandLogRotationNeeded = true;', // stale: the log is under the limit now
      '    bridge.AppendCommandLog("next;");',
      '    string stale = File.ReadAllText(archive) + "/" + File.ReadAllText(log) + "/" + commandLogRotationNeeded;',
      '    File.WriteAllText(log, new string(\'x\', 200));',
      '    commandLogRotationNeeded = true;',
      '    bridge.AppendCommandLog("after;");',
      '    string due = File.ReadAllText(archive).Length + "/" + File.ReadAllText(log) + "/" + commandLogRotationNeeded + "/" + File.Exists(Path.Combine(dir, "commands.rotating"));',
      '    return stale + "|" + due;',
      '  }',
      '}',
      '',
    ].join('\n'));
    const script = [
      `Add-Type -Path '${source.replace(/'/g, "''")}'`,
      `[Console]::Out.WriteLine([BridgeLog]::Run('${dir.replace(/'/g, "''")}'))`,
    ].join('; ');
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8' });
    const [stale, due] = output.trim().split(/\r?\n/).pop().split('|');
    // Stale flag: the archive keeps its history, the short log just grows, and the flag is cleared.
    assert.equal(stale, 'history/short;next;/False');
    // Over the limit: the 200-byte log becomes the archive and a fresh log starts with the new line.
    assert.equal(due, '200/after;/False/False');
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
