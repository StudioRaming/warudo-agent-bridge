import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { RUNTIME_FILE, PLAYGROUND_FOLDER } from '../src/install.mjs';

const INSTALL_URL = new URL('../src/install.mjs', import.meta.url).href;

// Install, reinstall and uninstall --purge with the bridge home and WARUDO in folders named in Korean and Japanese,
// as on a PC whose Windows user name is Korean. On Node 22.21 and 24.11, fs.cpSync and fs.rmSync end the process
// on such paths without a message, so the steps run in a child and its exit code is checked. The child's PATH is an
// empty folder, so client detection cannot reach a real claude CLI; clients are 'none' and WARUDO is a fake folder.
test('install, reinstall and uninstall --purge work in a home and WARUDO folder named in Korean and Japanese', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-cjk-'));
  try {
    const home = path.join(base, '사용자 홍길동', '.warudo-agent-bridge');
    const warudo = path.join(base, 'ゲーム', 'steamapps', 'common', 'Warudo');
    fs.mkdirSync(path.join(warudo, 'Warudo_Data', 'StreamingAssets', 'Playground'), { recursive: true });
    fs.mkdirSync(path.join(warudo, 'Warudo_Data', 'Managed'), { recursive: true });
    const emptyPath = path.join(base, 'empty-path');
    fs.mkdirSync(emptyPath);
    const steps = [
      `const { install, uninstall } = await import(${JSON.stringify(INSTALL_URL)});`,
      `const options = { home: ${JSON.stringify(home)}, warudo: ${JSON.stringify(warudo)}, clients: 'none' };`,
      "const first = install(options); console.log('install', first.app.copied, first.runtime.status);",
      "const second = install(options); console.log('reinstall', second.app.copied, second.runtime.status);",
      "const removed = uninstall({ ...options, purge: true }); console.log('uninstall', removed.purged);",
    ].join('\n');
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', steps], {
      cwd: emptyPath, encoding: 'utf8', timeout: 120_000, env: { ...process.env, PATH: emptyPath, WARUDO_PATH: '' },
    });
    assert.equal(run.status, 0, `child exited 0x${(run.status >>> 0).toString(16)}\n${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /^install true installed$/m);
    assert.match(run.stdout, /^reinstall true /m);
    assert.match(run.stdout, /^uninstall true$/m);
    // The reinstall backed up the first app copy; --purge kept only the backups.
    assert.deepEqual(fs.readdirSync(home), ['backups']);
    const backups = fs.readdirSync(path.join(home, 'backups'));
    assert.ok(backups.some((name) => fs.existsSync(path.join(home, 'backups', name, 'app', 'package.json'))), backups.join(', '));
    assert.equal(fs.existsSync(path.join(warudo, 'Warudo_Data', 'StreamingAssets', 'Playground', PLAYGROUND_FOLDER, RUNTIME_FILE)), false);
  } finally {
    await fs.promises.rm(base, { recursive: true, force: true });
  }
});
