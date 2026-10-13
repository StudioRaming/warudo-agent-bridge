import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, decodeParams } from '../src/cli.mjs';

test('params in UTF-16 are read, and text that is not UTF-8 fails instead of turning into U+FFFD', () => {
  const text = '{"name":"한글 テスト"}';
  assert.equal(decodeParams(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)])), text);
  // Windows PowerShell 5.1 Out-File writes UTF-16LE with a BOM.
  assert.equal(decodeParams(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])), text);
  // "{한글}" in code page 949, what 5.1 Set-Content writes on a Korean PC; it used to parse as "{��}".
  assert.throws(() => decodeParams(Buffer.from([0x7b, 0xc7, 0xd1, 0xb1, 0xdb, 0x7d])), /not UTF-8/);
});

test('a misspelled option stops the command instead of running the full default', () => {
  // install registers every detected client unless --clients says otherwise, so dropping an
  // unknown flag would change config files the user meant to leave alone.
  assert.throws(() => parseArgs(['install', '--runtime-only']), /Unknown option --runtime-only/);
  assert.throws(() => parseArgs(['install', '--client', 'codex']), /Unknown option --client/);
});

test('options accept both --name value and --name=value', () => {
  assert.deepEqual(parseArgs(['install', '--clients', 'codex', '--skip-runtime']).options, { clients: 'codex', skipRuntime: true });
  assert.deepEqual(parseArgs(['install', '--clients=claude-code,codex']).options, { clients: 'claude-code,codex' });
});

test('-v is a flag that never shifts the operation, and negative numbers stay positional', () => {
  const parsed = parseArgs(['call', '-v', 'character.pose.get']);
  assert.deepEqual(parsed.positional, ['call', 'character.pose.get']);
  assert.equal(parsed.options.version, true);
  assert.deepEqual(parseArgs(['call', 'camera.orbit', '-5']).positional, ['call', 'camera.orbit', '-5']);
});
