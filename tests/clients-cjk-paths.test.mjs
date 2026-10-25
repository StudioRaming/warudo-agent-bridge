import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

const CLIENTS_URL = new URL('../src/clients.mjs', import.meta.url).href;

// Client configs sit under the user's profile, whose name is often Korean or Japanese. On Windows, Node 24.11's
// fs.rmSync ends the process without a message on such a path, so the failed write runs in a child and its exit
// code is checked.
test('a failed config write in a folder named in Korean throws and leaves no temp file', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-cjk-clients-'));
  try {
    const folder = path.join(base, '설정 폴더');
    // A non-empty directory in the way makes the final rename fail on every platform.
    const target = path.join(folder, 'config.json');
    fs.mkdirSync(path.join(target, 'inside'), { recursive: true });
    const code = [
      `const { writeAtomic } = await import(${JSON.stringify(CLIENTS_URL)});`,
      `try { writeAtomic(${JSON.stringify(target)}, '{}'); console.log('no error'); } catch (error) { console.log('threw', error.code); }`,
    ].join('\n');
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(run.status, 0, `child exited 0x${(run.status >>> 0).toString(16)}\n${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /^threw /m);
    assert.deepEqual(fs.readdirSync(folder), ['config.json']);
  } finally {
    await fs.promises.rm(base, { recursive: true, force: true });
  }
});
