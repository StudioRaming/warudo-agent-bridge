import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { uninstall } from '../src/install.mjs';
import { main } from '../src/cli.mjs';
import { removeTemp } from './helpers/temp.mjs';

test('uninstall --purge returns its report when the home was never created', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-uninstall-'));
  try {
    const home = path.join(scratch, 'never-installed');
    // An explicit, empty WARUDO folder and no clients: nothing is backed up, so nothing creates the home.
    const report = uninstall({ home, warudo: path.join(scratch, 'no-warudo'), clients: 'none', purge: true });
    assert.equal(report.purged, true);
    assert.equal(report.runtime, 'warudo-not-found');
  } finally {
    removeTemp(scratch);
  }
});

test('uninstall with an unknown client fails with exit code 1 instead of an uncaught error', async () => {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    assert.equal(await main(['uninstall', '--clients', 'foo']), 1);
  } finally {
    process.stderr.write = original;
  }
  assert.match(written.join(''), /uninstall failed: Unknown client\(s\): foo/);
});

function scratchHome(files) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-purge-'));
  const home = path.join(scratch, 'home');
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true });
    fs.writeFileSync(path.join(home, name), text);
  }
  return { scratch, home };
}

test('uninstall --purge refuses a folder that is not a bridge home, before anything is removed', () => {
  const { scratch, home } = scratchHome({ 'Notes/todo.txt': 'mine', 'config.json': '{}' });
  try {
    const playground = path.join(scratch, 'warudo', 'Warudo_Data', 'StreamingAssets', 'Playground', 'WarudoAgentBridge');
    fs.mkdirSync(playground, { recursive: true });
    fs.writeFileSync(path.join(playground, 'WarudoAgentBridge.cs'), '// runtime');
    assert.throws(
      () => uninstall({ home, warudo: path.join(scratch, 'warudo'), clients: 'none', purge: true }),
      /PURGE_REFUSED: .* does not look like a WARUDO Agent Bridge home .*nothing was removed\./,
    );
    assert.equal(fs.readFileSync(path.join(home, 'Notes', 'todo.txt'), 'utf8'), 'mine');
    assert.equal(fs.existsSync(path.join(home, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(playground, 'WarudoAgentBridge.cs')), true, 'the runtime was not removed either');
  } finally {
    removeTemp(scratch);
  }
});

test('uninstall --purge empties a bridge home except backups, for each marker', () => {
  const packageName = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name;
  // What the install and the running plugin really write: the receipt names this home, state.json names it too.
  const markers = {
    'install-receipt.json': (home) => ({ 'install-receipt.json': JSON.stringify({ installedUtc: '2026-01-01T00:00:00.000Z', version: '0.3.0', home }) }),
    'runtime/state.json': (home) => ({ 'runtime/state.json': JSON.stringify({ protocol: 2, version: '0.3.0', features: [], home, mailboxRoot: path.join(home, 'runtime') }) }),
    'app/package.json': () => ({ 'app/package.json': JSON.stringify({ name: packageName }) }),
  };
  for (const [label, filesOf] of Object.entries(markers)) {
    const { scratch, home } = scratchHome({ 'config.json': '{}', 'backups/keep.txt': 'x' });
    try {
      for (const [name, text] of Object.entries(filesOf(home))) {
        fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true });
        fs.writeFileSync(path.join(home, name), text);
      }
      const report = uninstall({ home, warudo: path.join(scratch, 'no-warudo'), clients: 'none', purge: true });
      assert.equal(report.purged, true, label);
      assert.deepEqual(fs.readdirSync(home), ['backups'], label);
    } finally {
      removeTemp(scratch);
    }
  }
});

test('uninstall --purge refuses an app/package.json that belongs to another package', () => {
  const { scratch, home } = scratchHome({ 'app/package.json': JSON.stringify({ name: 'something-else' }) });
  try {
    assert.throws(() => uninstall({ home, warudo: path.join(scratch, 'no-warudo'), clients: 'none', purge: true }), /PURGE_REFUSED/);
  } finally {
    removeTemp(scratch);
  }
});

// A file that merely has the name of a marker proves nothing: another program can keep a runtime/state.json or an
// install-receipt.json, and a mistyped --home or WARUDO_AGENT_BRIDGE_HOME would then let --purge empty its folder.
test('uninstall --purge refuses marker files that do not name this home', () => {
  const foreign = (home) => ({
    'an empty receipt': { 'install-receipt.json': '{}' },
    'an empty state file': { 'runtime/state.json': '{}' },
    'a receipt of another home': { 'install-receipt.json': JSON.stringify({ installedUtc: 'x', version: '0.3.0', home: path.join(home, '..', 'elsewhere') }) },
    'a state file of another home': { 'runtime/state.json': JSON.stringify({ protocol: 2, features: [], home: path.join(home, '..', 'elsewhere') }) },
    'a receipt that is not JSON': { 'install-receipt.json': 'not json' },
  });
  for (const label of Object.keys(foreign('x'))) {
    const { scratch, home } = scratchHome({ 'Notes/todo.txt': 'mine' });
    try {
      for (const [name, text] of Object.entries(foreign(home)[label])) {
        fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true });
        fs.writeFileSync(path.join(home, name), text);
      }
      assert.throws(() => uninstall({ home, warudo: path.join(scratch, 'no-warudo'), clients: 'none', purge: true }), /PURGE_REFUSED/, label);
      assert.equal(fs.readFileSync(path.join(home, 'Notes', 'todo.txt'), 'utf8'), 'mine', label);
    } finally {
      removeTemp(scratch);
    }
  }
});
