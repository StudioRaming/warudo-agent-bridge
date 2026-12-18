import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { removeRuntime, PACKAGE_ROOT, PLAYGROUND_FOLDER } from '../src/install.mjs';
import { warudoLayout } from '../src/warudo-locate.mjs';

const INSTALL_URL = new URL('../src/install.mjs', import.meta.url).href;

// Backups copy links as links, as fs.cpSync did: a broken one must not stop an uninstall halfway, and a link to a
// folder outside must neither be copied through nor emptied. Junctions need no admin rights on Windows.
test('uninstall backs up folder links as links, maps one into its own folder into the backup and leaves targets alone', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-copy-'));
  try {
    const root = path.join(base, 'steamapps', 'common', 'Warudo');
    fs.mkdirSync(path.join(root, 'Warudo_Data', 'StreamingAssets', 'Playground', PLAYGROUND_FOLDER), { recursive: true });
    fs.mkdirSync(path.join(root, 'Warudo_Data', 'Managed'), { recursive: true });
    const layout = warudoLayout(root);
    const runtime = path.join(layout.playground, PLAYGROUND_FOLDER);
    fs.writeFileSync(path.join(runtime, 'AgentBridgePlugin.cs'), '// runtime');
    const missing = path.join(base, 'missing');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
    fs.symlinkSync(missing, path.join(runtime, 'broken'), 'junction');
    fs.symlinkSync(outside, path.join(runtime, 'live'), 'junction');
    // A junction to the folder's own data names the folder's place before it is renamed to staging.
    fs.mkdirSync(path.join(runtime, 'data'));
    fs.symlinkSync(path.join(runtime, 'data'), path.join(runtime, 'inner'), 'junction');

    const backup = removeRuntime(layout, path.join(base, 'backups'));

    assert.equal(fs.existsSync(runtime), false);
    assert.ok(fs.existsSync(path.join(backup, 'AgentBridgePlugin.cs')));
    for (const [name, target] of [['broken', missing], ['live', outside], ['inner', path.join(backup, 'data')]]) {
      assert.ok(fs.lstatSync(path.join(backup, name)).isSymbolicLink(), `${name} was not kept as a link`);
      assert.equal(path.resolve(fs.readlinkSync(path.join(backup, name))).toLowerCase(), target.toLowerCase());
    }
    assert.deepEqual(fs.readdirSync(outside), ['keep.txt']);
  } finally {
    await fs.promises.rm(base, { recursive: true, force: true });
  }
});

// A relative file link to a file in the same folder still works in the backup after the folder is removed. File links
// need admin rights or Developer Mode on Windows (CI runners have them), so the test skips without them.
test('uninstall backs up a link to a file in the same folder so it works after the original is gone', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-copy-'));
  try {
    const root = path.join(base, 'steamapps', 'common', 'Warudo');
    const runtime = path.join(root, 'Warudo_Data', 'StreamingAssets', 'Playground', PLAYGROUND_FOLDER);
    fs.mkdirSync(path.join(runtime, 'data'), { recursive: true });
    fs.mkdirSync(path.join(root, 'Warudo_Data', 'Managed'), { recursive: true });
    fs.writeFileSync(path.join(runtime, 'data', 'real.txt'), 'real');
    try {
      fs.symlinkSync(path.join('data', 'real.txt'), path.join(runtime, 'notes.txt'), 'file');
    } catch (error) {
      if (error.code !== 'EPERM') throw error;
      t.skip('creating a file link needs admin rights or Developer Mode');
      return;
    }
    // An absolute one names the folder's place before the rename to staging, so it must not turn into a junction.
    fs.symlinkSync(path.join(runtime, 'data', 'real.txt'), path.join(runtime, 'absolute.txt'), 'file');

    const backup = removeRuntime(warudoLayout(root), path.join(base, 'backups'));

    assert.equal(fs.existsSync(runtime), false);
    for (const name of ['notes.txt', 'absolute.txt']) {
      assert.equal(path.resolve(path.dirname(path.join(backup, name)), fs.readlinkSync(path.join(backup, name))).toLowerCase(),
        path.join(backup, 'data', 'real.txt').toLowerCase());
      assert.equal(fs.readFileSync(path.join(backup, name), 'utf8'), 'real');
    }
  } finally {
    await fs.promises.rm(base, { recursive: true, force: true });
  }
});

// A home inside a folder install copies from (install --home .\src\home) would copy that folder into itself without
// end. Runs in a child with an empty PATH and a timeout, so a regression can neither reach a real claude CLI nor hang.
test('install refuses a home inside a folder it copies from, before any file changes', async () => {
  const home = path.join(PACKAGE_ROOT, 'src', `.wab-test-home-${process.pid}`);
  const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-copy-path-'));
  try {
    const steps = [
      `const { install } = await import(${JSON.stringify(INSTALL_URL)});`,
      `try { install({ home: ${JSON.stringify(home)}, clients: 'none', skipRuntime: true }); console.log('installed'); } catch (error) { console.log('refused', error.message); }`,
    ].join('\n');
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', steps], {
      cwd: emptyPath, encoding: 'utf8', timeout: 60_000, env: { ...process.env, PATH: emptyPath, WARUDO_PATH: '' },
    });
    assert.equal(run.status, 0, `child exited 0x${(run.status >>> 0).toString(16)}\n${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /^refused .*inside .*src/m);
    assert.equal(fs.existsSync(home), false);
  } finally {
    await fs.promises.rm(home, { recursive: true, force: true });
    await fs.promises.rm(emptyPath, { recursive: true, force: true });
  }
});
