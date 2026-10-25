import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerClient, unregisterClient } from '../src/clients.mjs';
import { removeTemp } from './helpers/temp.mjs';

const entry = { command: 'node', args: ['bridge.mjs', 'mcp'] };

// Points Codex at a temp CODEX_HOME (clients.mjs reads it on every call), so the real ~/.codex is never touched.
function withCodexHome(run) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-clients-'));
  const home = path.join(base, 'codex');
  fs.mkdirSync(home);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    return run({ base, home, config: path.join(home, 'config.toml') });
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    removeTemp(base);
  }
}

test('registering in Codex backs up the old config once and does not overwrite that backup when nothing changes', () => {
  withCodexHome(({ base, home, config }) => {
    const old = 'model = "gpt-5"\n';
    fs.writeFileSync(config, old);
    const backupDir = path.join(base, 'backups');

    const first = registerClient('codex', entry, { backupDir });
    assert.equal(first.status, 'registered');
    assert.ok(path.resolve(first.file).startsWith(home + path.sep), 'the config under test is the temp one');
    assert.ok(first.backup && fs.existsSync(first.backup), 'a backup was written');
    assert.equal(fs.readFileSync(first.backup, 'utf8'), old);
    const written = fs.readFileSync(config, 'utf8');
    assert.ok(written.startsWith(old) && written.includes('[mcp_servers.warudo-agent-bridge]'));

    const second = registerClient('codex', entry, { backupDir });
    assert.equal(second.status, 'unchanged');
    assert.equal(second.backup, undefined);
    assert.equal(fs.readFileSync(first.backup, 'utf8'), old, 'the first backup still holds the user\'s original file');
    assert.equal(fs.readFileSync(config, 'utf8'), written);
  });
});

test('registering in Codex with no config file creates it and reports no backup', () => {
  withCodexHome(({ base, config }) => {
    const result = registerClient('codex', entry, { backupDir: path.join(base, 'backups') });
    assert.equal(result.status, 'registered');
    assert.equal(result.backup, null);
    assert.ok(fs.readFileSync(config, 'utf8').includes('[mcp_servers.warudo-agent-bridge]'));
    assert.equal(fs.existsSync(path.join(base, 'backups')), false, 'nothing to back up, no folder made');
  });
});

test('unregistering from Codex backs up the config with the entry in it and keeps other settings', () => {
  withCodexHome(({ base, config }) => {
    fs.writeFileSync(config, 'model = "gpt-5"\n');
    registerClient('codex', entry, { backupDir: path.join(base, 'register-backups') });
    const withEntry = fs.readFileSync(config, 'utf8');

    const result = unregisterClient('codex', { backupDir: path.join(base, 'remove-backups') });
    assert.equal(result.status, 'removed');
    assert.equal(fs.readFileSync(result.backup, 'utf8'), withEntry, 'the backup is the file as it was before removal');
    const after = fs.readFileSync(config, 'utf8');
    assert.ok(!after.includes('warudo-agent-bridge'));
    assert.ok(after.includes('model = "gpt-5"'));

    assert.equal(unregisterClient('codex', { backupDir: path.join(base, 'again') }).status, 'absent');
  });
});
