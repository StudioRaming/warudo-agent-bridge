import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/compile-runtime.mjs', import.meta.url));

// `npm run check:runtime -- --warudo=DIR` (the form the CLI accepts) and a bare `--warudo` were ignored, so the
// check fell back to the Steam install and reported OK for a WARUDO nobody asked to check. Every case here stops
// before the compiler runs; WARUDO_PATH names a missing folder so no run can reach an installed WARUDO.
test('check:runtime checks the WARUDO it was given, or stops', () => {
  const missing = path.join(os.tmpdir(), 'wab-no-such-warudo');
  const run = (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, WARUDO_PATH: path.join(missing, 'env') } });
    return [result.status, result.stderr.trim()];
  };
  const [status, message] = run(`--warudo=${missing}`);
  assert.equal(status, 2);
  assert.ok(message.includes(`WARUDO not found at ${missing}.`), message);
  assert.deepEqual(run('--warudo')[0], 2);
  assert.match(run('--warudo')[1], /--warudo needs the WARUDO install folder/);
  assert.match(run('--warduo', missing)[1], /Unknown argument --warduo/);
});
