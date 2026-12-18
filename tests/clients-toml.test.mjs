import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerClient, removeCodexServer, unregisterClient, upsertCodexServer } from '../src/clients.mjs';
import { removeTemp } from './helpers/temp.mjs';

for (const line of ['# document """ syntax', "# document ''' syntax", 'model = "x" # """', 'note = \'"""\'', "note = \"'''\""]) {
  test('quote markers outside multiline strings do not hide tables: ' + line, () => {
    const prefix = line + '\n';
    const before = prefix + '[mcp_servers.warudo-agent-bridge]\ncommand = "old"\n[features]\nx = true\n';
    const result = removeCodexServer(before);
    assert.equal(result.removed, 1);
    assert.equal(result.text, prefix + '[features]\nx = true\n');
    const entry = { command: 'node', args: ['bridge.mjs'] };
    const updated = upsertCodexServer(before, entry).text;
    assert.equal(upsertCodexServer(updated, entry).text, updated);
  });
}

test('real multiline strings keep embedded table headers', () => {
  const prefix = 'notes = """\n[mcp_servers.warudo-agent-bridge]\n# this is string content\n"""\n';
  const result = removeCodexServer(prefix + '[mcp_servers.warudo-agent-bridge]\ncommand = "old"\n');
  assert.equal(result.removed, 1);
  assert.equal(result.text, prefix);
});

test('escaped quotes do not close a multiline basic string', () => {
  const prefix = ['notes = """', String.raw`escaped \""" marker`, '[mcp_servers.warudo-agent-bridge]', '"""', ''].join('\n');
  const result = removeCodexServer(prefix + '[mcp_servers.warudo-agent-bridge]\ncommand = "old"\n');
  assert.equal(result.removed, 1);
  assert.equal(result.text, prefix);
});

for (const quote of ['"', "'"]) {
  test('four and five quote endings resume table parsing: ' + quote, () => {
    for (const count of [4, 5]) {
      const prefix = 'notes = ' + quote.repeat(3) + '\ntext' + quote.repeat(count) + '\n';
      const result = removeCodexServer(prefix + '[mcp_servers.warudo-agent-bridge]\ncommand = "old"\n');
      assert.equal(result.removed, 1);
      assert.equal(result.text, prefix);
    }
  });
}

test('comment quote markers inside a removed table do not consume the next table', () => {
  const before = '[mcp_servers.warudo-agent-bridge]\ncommand = "old" # """\n[features]\nx = true\n';
  assert.equal(removeCodexServer(before).text, '[features]\nx = true\n');
});

test('a re-install keeps the env sub-table and unknown keys the user added to the bridge table', () => {
  const entry = { command: 'node', args: ['bridge.mjs'] };
  const before = [
    '[features]', 'x = true', '',
    '[mcp_servers.warudo-agent-bridge]', 'command = "old"', 'args = [', '  "old.mjs",', ']',
    '# keep this note', 'env_vars = ["PATH"]', 'enabled = false', '',
    '[mcp_servers.warudo-agent-bridge.env]', 'WARUDO_AGENT_BRIDGE_HOME = "D:\\bridge"', '',
    '[mcp_servers.other]', 'command = "o"', '',
  ].join('\n');
  const updated = upsertCodexServer(before, entry).text;
  assert.match(updated, /\[mcp_servers\.warudo-agent-bridge\]\ncommand = 'node'\nargs = \['bridge\.mjs'\]\nstartup_timeout_sec = 20\ntool_timeout_sec = 180\nenabled = true\n# keep this note\nenv_vars = \["PATH"\]\n\n\[mcp_servers\.warudo-agent-bridge\.env\]\nWARUDO_AGENT_BRIDGE_HOME = "D:\\bridge"\n$/);
  assert.equal(updated.match(/\[mcp_servers\.warudo-agent-bridge\.env\]/g).length, 1);
  assert.equal(updated.includes('old.mjs'), false);
  assert.match(updated, /\[features\]\nx = true\n\n+\[mcp_servers\.other\]\ncommand = "o"/);
  assert.equal(upsertCodexServer(updated, entry).text, updated, 'a second run changes nothing');
});

for (const [label, text] of [
  ['an inline table under [mcp_servers]', '[mcp_servers]\nwarudo-agent-bridge = { command = "x", args = [] }\n'],
  ['a dotted key at the top level', 'mcp_servers.warudo-agent-bridge.command = "x"\n'],
  ['a dotted key under [mcp_servers]', '[mcp_servers]\nwarudo-agent-bridge.command = "x"\n'],
  ['an inline mcp_servers table', 'mcp_servers = { "warudo-agent-bridge" = { command = "x" } }\n'],
]) {
  test('codex registration fails instead of writing a duplicate server for ' + label, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-codex-'));
    const saved = process.env.CODEX_HOME;
    process.env.CODEX_HOME = dir;
    try {
      const file = path.join(dir, 'config.toml');
      fs.writeFileSync(file, text);
      const entry = { command: 'node', args: ['bridge.mjs'] };
      assert.throws(() => upsertCodexServer(text, entry), /inline table or dotted key/);
      const result = registerClient('codex', entry, { backupDir: path.join(dir, 'bk') });
      assert.equal(result.status, 'failed');
      assert.match(result.detail, /inline table or dotted key/);
      assert.equal(fs.readFileSync(file, 'utf8'), text);
      assert.equal(unregisterClient('codex', { backupDir: path.join(dir, 'bk') }).status, 'failed');
    } finally {
      if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved;
      removeTemp(dir);
    }
  });
}

test('a re-install with both the current and the 0.1 bridge table defines each kept key and sub-table once', () => {
  const entry = { command: 'node', args: ['bridge.mjs'] };
  const before = [
    '[mcp_servers.warudo-agent-bridge]', 'command = "new"', 'enabled = true', 'env.TOKEN = "a"', 'note = "current"', '',
    '[mcp_servers.warudo-agent-bridge.env]', 'HOME_A = "1"', '',
    '[mcp_servers.warudo_agent_bridge]', 'command = "old"', 'note = "legacy"', 'extra = 1', '',
    '[mcp_servers.warudo_agent_bridge.env]', 'HOME_A = "2"', 'HOME_B = "3"', '',
  ].join('\n');
  const updated = upsertCodexServer(before, entry).text;
  assert.equal(updated.match(/^note = /gm).length, 1);
  assert.match(updated, /^note = "current"$/m, 'the first table in the file wins');
  assert.match(updated, /^env\.TOKEN = "a"$/m, 'a dotted key after a managed key is kept');
  assert.match(updated, /^extra = 1$/m);
  assert.equal(updated.match(/^\[mcp_servers\.warudo-agent-bridge\.env\]$/gm).length, 1);
  assert.equal(updated.match(/^HOME_A = /gm).length, 1);
  assert.match(updated, /^HOME_A = "1"$/m);
  assert.match(updated, /^HOME_B = "3"$/m, 'keys only the 0.1 sub-table had are merged in');
  assert.equal(updated.includes('warudo_agent_bridge'), false);
  assert.equal(upsertCodexServer(updated, entry).text, updated, 'a second run changes nothing');
});

// The same table can be spelled with quotes in the current entry and without in the 0.1 entry. Both are one
// TOML table, so the merged file must hold it once, or Codex rejects the whole config.toml.
test('a quoted and a bare spelling of the same bridge sub-table are merged into one table', () => {
  const entry = { command: 'node', args: ['bridge.mjs'] };
  const before = [
    '[mcp_servers."warudo-agent-bridge"]', 'command = "new"', '',
    '[mcp_servers."warudo-agent-bridge".env]', 'KEEP_A = "1"', '',
    '[mcp_servers.warudo_agent_bridge]', 'command = "old"', '',
    '[mcp_servers.warudo_agent_bridge.env]', 'KEEP_B = "2"', '',
  ].join('\n');
  const updated = upsertCodexServer(before, entry).text;
  assert.equal(updated.match(/^\[mcp_servers\.[^\]]*\.env\]$/gm).length, 1, updated);
  assert.match(updated, /^KEEP_A = "1"$/m);
  assert.match(updated, /^KEEP_B = "2"$/m);
  assert.equal(upsertCodexServer(updated, entry).text, updated, 'a second run changes nothing');
});

test('an env key in one bridge table and an env sub-table in the other leave the file unchanged and report it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-codex-'));
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  try {
    const text = [
      '[mcp_servers.warudo-agent-bridge]', 'command = "new"', 'env = { KEEP_A = "1" }', '',
      '[mcp_servers.warudo_agent_bridge]', 'command = "old"', '',
      '[mcp_servers.warudo_agent_bridge.env]', 'KEEP_B = "2"', '',
    ].join('\n');
    const file = path.join(dir, 'config.toml');
    fs.writeFileSync(file, text);
    const entry = { command: 'node', args: ['bridge.mjs'] };
    assert.throws(() => upsertCodexServer(text, entry), /cannot merge safely/);
    const result = registerClient('codex', entry, { backupDir: path.join(dir, 'bk') });
    assert.equal(result.status, 'failed');
    assert.match(result.detail, /cannot merge safely/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved;
    removeTemp(dir);
  }
});
