import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const inspect = fs.readFileSync(new URL('../runtime/AgentBridgePlugin.Inspect.cs', import.meta.url), 'utf8');
const objects = fs.readFileSync(new URL('../runtime/AgentBridgePlugin.Objects.cs', import.meta.url), 'utf8');
const plugin = fs.readFileSync(new URL('../runtime/AgentBridgePlugin.cs', import.meta.url), 'utf8');

// Patch tools return before values so an agent can put a field back. Reads clipped strings at 1024 characters while
// writes took 2048, so restoring a 1500-character text wrote the clipped copy and reported success; a value read as
// REDACTED was written back literally; and an unset string (read as null) could not be restored at all.
// Compiled with Windows PowerShell's .NET Framework, with just enough of Newtonsoft's JToken for the string code.
test('a string read by a get or a patch before value writes back exactly, or the write fails', { skip: process.platform !== 'win32' && 'needs Windows PowerShell to compile the C# source' }, async () => {
  const read = inspect.match(/^ +if \(value is string\) \{.*\}$/m);
  const write = objects.match(/ {12}if \(type == typeof\(string\)\)\s*\{[\s\S]*?\n {12}\}/);
  const constants = objects.match(/ {8}const int MaxStringChars[\s\S]*?const string Redacted = [^;]+;/);
  const sensitive = plugin.match(/ {8}static bool Sensitive\(string value\)\s*\{[\s\S]*?\n {8}\}/);
  const clip = plugin.match(/ {8}static string Clip\(string text, int max\)\s*\{[\s\S]*?\n {8}\}/);
  assert.ok(read && write && constants && sensitive && clip, 'a string read/write piece was not found in the runtime source');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-string-'));
  try {
    const source = path.join(dir, 'StringRoundTrip.cs');
    fs.writeFileSync(source, [
      'using System; using System.Linq;',
      'public enum JTokenType { Null, String }',
      'public class JToken { public JTokenType Type; public object Raw; public T Value<T>() { return (T)Raw; } }',
      'public class JValue : JToken {',
      '  public JValue(string s) { Type = s == null ? JTokenType.Null : JTokenType.String; Raw = s; }',
      '  public static JValue CreateNull() { return new JValue((string)null); }',
      '}',
      'public class Fields {',
      constants[0],
      sensitive[0],
      clip[0],
      '  static JToken Read(object value) {',
      '    if (value == null) return JValue.CreateNull();',
      read[0],
      '    return null;',
      '  }',
      '  static object Write(JToken token, Type type) {',
      write[0],
      '    return null;',
      '  }',
      '  static string RoundTrip(string original) {',
      '    try { var back = (string)Write(Read(original), typeof(string)); return back == original ? "same" : "changed:" + (back == null ? "null" : back.Length.ToString()); }',
      '    catch (ArgumentException) { return "refused"; }',
      '  }',
      '  public static string Run() {',
      '    return string.Join("/", new[] { RoundTrip(new string(\'a\', 1500)), RoundTrip(new string(\'b\', 2048)), RoundTrip(new string(\'c\', 3000)),',
      '      RoundTrip("Secret Santa at 9"), RoundTrip(null), RoundTrip("") });',
      '  }',
      '}',
      '',
    ].join('\n'));
    const script = [
      `Add-Type -Path '${source.replace(/'/g, "''")}'`,
      '[Console]::Out.WriteLine([Fields]::Run())',
    ].join('; ');
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8' });
    // 1500 and 2048 characters restore exactly; 3000 reads back cut short and the write refuses it; a redacted value
    // is refused; null and "" restore.
    assert.equal(output.trim().split(/\r?\n/).pop(), 'same/same/refused/refused/same/same');
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
