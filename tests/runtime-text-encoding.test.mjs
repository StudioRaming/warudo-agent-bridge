import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const core = fs.readFileSync(new URL('../runtime/AgentBridgePlugin.cs', import.meta.url), 'utf8');

// Compiles the runtime's own AtomicWrite and Clip with Windows PowerShell's .NET Framework, whose File.WriteAllText
// and StreamWriter come from the same reference source as Unity's Mono, and runs them on text holding a lone UTF-16
// surrogate: a log line or field value cut inside an emoji, or a name a request sent as "\ud83d".
test('runtime writes text with a lone surrogate instead of throwing, and clips without splitting a pair', { skip: process.platform !== 'win32' && 'needs Windows PowerShell to compile the C# source' }, async () => {
  const pieces = [
    core.match(/ {8}static readonly System\.Text\.UTF8Encoding Utf8 = [^;]+;/),
    core.match(/ {8}static string Clip\(string text, int max\)\s*\{[\s\S]*?\n {8}\}/),
    core.match(/ {8}static void AtomicWrite\(string path, string value\)\s*\{[\s\S]*?\n {8}\}/),
  ];
  assert.ok(pieces.every(Boolean), 'Utf8, Clip or AtomicWrite was not found in runtime/AgentBridgePlugin.cs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-text-'));
  try {
    const source = path.join(dir, 'Text.cs');
    fs.writeFileSync(source, [
      'using System; using System.IO;',
      'public static class BridgeText {',
      ...pieces.map((piece) => piece[0]),
      '  public static string Run(string dir) {',
      '    string target = Path.Combine(dir, "response.json");',
      '    string lone = "a" + (char)0xD83D + "b";',
      '    AtomicWrite(target, lone);',
      '    string first = BitConverter.ToString(File.ReadAllBytes(target));',
      '    AtomicWrite(target, "{\\"ok\\":true}");', // over an existing file: the File.Replace branch
      '    string emoji = char.ConvertFromUtf32(0x1F600);',
      '    string cut = Clip(new string(\'x\', 4095) + emoji, 4096);',
      '    return string.Join("|", first, File.ReadAllText(target), Directory.GetFiles(dir, "*.tmp").Length,',
      '      cut.Length, char.IsHighSurrogate(cut[cut.Length - 1]), Clip(new string(\'x\', 4094) + emoji, 4096).Length, Clip("ab", 4096));',
      '  }',
      '}',
      '',
    ].join('\n'));
    const script = [
      `Add-Type -Path '${source.replace(/'/g, "''")}'`,
      `[Console]::Out.WriteLine([BridgeText]::Run('${dir.replace(/'/g, "''")}'))`,
    ].join('; ');
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8' });
    const [first, second, temps, cutLength, endsHigh, wholePairLength, short] = output.trim().split(/\r?\n/).pop().split('|');
    // The lone surrogate became U+FFFD (EF-BF-BD); before the fix WriteAllText threw EncoderFallbackException.
    assert.equal(first, '61-EF-BF-BD-62');
    assert.equal(second, '{"ok":true}');
    assert.equal(temps, '0');
    // 4095 x's and an emoji clipped at 4096 drop the whole emoji; 4094 x's keep it (4096 units, nothing cut).
    assert.equal(cutLength, '4095');
    assert.equal(endsHigh, 'False');
    assert.equal(wholePairLength, '4096');
    assert.equal(short, 'ab');
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
