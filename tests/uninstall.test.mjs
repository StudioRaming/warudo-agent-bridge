import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { uninstall } from '../src/install.mjs';
import { main } from '../src/cli.mjs';

test('uninstall --purge returns its report when the home was never created', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-uninstall-'));
  try {
    const home = path.join(scratch, 'never-installed');
    // An explicit, empty WARUDO folder and no clients: nothing is backed up, so nothing creates the home.
    const report = uninstall({ home, warudo: path.join(scratch, 'no-warudo'), clients: 'none', purge: true });
    assert.equal(report.purged, true);
    assert.equal(report.runtime, 'warudo-not-found');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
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
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('uninstall --purge empties a bridge home except backups, for each marker', () => {
  const packageName = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name;
  const markers = {
    'install-receipt.json': { 'install-receipt.json': '{}' },
    'runtime/state.json': { 'runtime/state.json': '{}' },
    'app/package.json': { 'app/package.json': JSON.stringify({ name: packageName }) },
  };
  for (const [label, files] of Object.entries(markers)) {
    const { scratch, home } = scratchHome({ ...files, 'config.json': '{}', 'backups/keep.txt': 'x' });
    try {
      const report = uninstall({ home, warudo: path.join(scratch, 'no-warudo'), clients: 'none', purge: true });
      assert.equal(report.purged, true, label);
      assert.deepEqual(fs.readdirSync(home), ['backups'], label);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
});

test('uninstall --purge refuses an app/package.json that belongs to another package', () => {
  const { scratch, home } = scratchHome({ 'app/package.json': JSON.stringify({ name: 'something-else' }) });
  try {
    assert.throws(() => uninstall({ home, warudo: path.join(scratch, 'no-warudo'), clients: 'none', purge: true }), /PURGE_REFUSED/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
