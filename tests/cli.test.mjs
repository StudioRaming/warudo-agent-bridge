import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { main, parseArgs, decodeParams } from '../src/cli.mjs';
import { removeTemp } from './helpers/temp.mjs';

async function capture(argv) {
  const write = process.stdout.write;
  let out = '';
  process.stdout.write = (chunk) => { out += chunk; return true; };
  try {
    return { code: await main(argv), out };
  } finally {
    process.stdout.write = write;
  }
}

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

for (const value of ['abc', '0', '-5', '1e999', 'NaN']) {
  test('lease acquire rejects ' + value + ' like other argument errors, without contacting WARUDO', async () => {
    const { code, out } = await capture(['lease', 'acquire', value, '--home', path.join(os.tmpdir(), 'wab-no-such-home')]);
    assert.equal(code, 2);
    assert.equal(JSON.parse(out).error.code, 'INVALID_PARAMS');
    assert.match(JSON.parse(out).error.message, /greater than 0/);
  });
}

test('install exits 1 when a client registration failed, and still prints the report', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-cli-install-'));
  const saved = process.env.APPDATA;
  process.env.APPDATA = dir;
  // No claude CLI to detect or run; nothing outside the temp folder is touched.
  t.mock.method(childProcess, 'spawnSync', () => ({ error: Object.assign(new Error('not found'), { code: 'ENOENT' }), status: null }));
  syncBuiltinESMExports();
  try {
    const file = path.join(dir, 'Claude', 'claude_desktop_config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{\n  // comment\n}\n');
    const args = ['install', '--home', path.join(dir, 'home'), '--skip-runtime', '--clients', 'claude-desktop'];
    const failed = await capture(args);
    assert.equal(failed.code, 1);
    assert.match(failed.out, /claude-desktop\s+failed/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{\n  // comment\n}\n');

    fs.writeFileSync(file, '{}\n');
    assert.equal((await capture(args)).code, 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (saved === undefined) delete process.env.APPDATA; else process.env.APPDATA = saved;
    removeTemp(dir);
  }
});
