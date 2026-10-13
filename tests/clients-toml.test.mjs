import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerClient, removeCodexServer, unregisterClient, upsertCodexServer } from '../src/clients.mjs';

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
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
