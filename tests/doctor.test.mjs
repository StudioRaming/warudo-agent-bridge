import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { install, doctor, mcpSelfTest } from '../src/install.mjs';
import { writeFakeApp, fakePidOf, isAlive } from './helpers/fake-mcp-app.mjs';
import { removeTemp } from './helpers/temp.mjs';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wab-doctor-'));
const find = (result, name) => result.checks.find((check) => check.name === name);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitDead(pid) {
  for (let i = 0; i < 40 && isAlive(pid); i += 1) await sleep(50);
  return !isAlive(pid);
}

// On a loaded machine node can take seconds to start, so a short self-test timeout may kill the child before its
// first line writes the pid file. A child that was not killed writes it once it starts, so give it time to show up.
async function childKilled(home) {
  const file = path.join(home, 'fake-pid.txt');
  for (let i = 0; i < 160 && !fs.existsSync(file); i += 1) await sleep(50);
  return fs.existsSync(file) ? waitDead(fakePidOf(home)) : true;
}

test('self-test fails an app whose tools/list lacks ttlMs and cacheScope, and leaves no child', async () => {
  const home = temp();
  const entry = writeFakeApp(home, 'no-cache');
  const started = Date.now();
  const result = await mcpSelfTest(entry, { home });
  assert.equal(result.ok, false);
  assert.match(result.detail, /ttlMs/);
  assert.ok(Date.now() - started < 4000);
  assert.ok(await waitDead(fakePidOf(home)), 'child was killed');
  removeTemp(home);
});

test('self-test accepts a server with cache fields and a 2025-06-18 initialize', async () => {
  const home = temp();
  const entry = writeFakeApp(home, 'ok');
  const result = await mcpSelfTest(entry, { home });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(result.tools, ['warudo_status']);
  assert.ok(await waitDead(fakePidOf(home)));
  removeTemp(home);
});

test('self-test gives up on a silent server at the timeout and kills it', async () => {
  const home = temp();
  const entry = writeFakeApp(home, 'hang');
  const started = Date.now();
  const result = await mcpSelfTest(entry, { home, timeoutMs: 700 });
  assert.equal(result.ok, false);
  assert.match(result.detail, /700 ms/);
  assert.ok(Date.now() - started < 4000);
  assert.ok(await childKilled(home), 'hung child was killed');
  removeTemp(home);
});

test('doctor reports FAIL for the regressed app and exits not-ok', async () => {
  const home = temp();
  writeFakeApp(home, 'no-cache');
  const result = await doctor({ home });
  assert.equal(find(result, 'mcp self-test').ok, false);
  assert.equal(result.ok, false);
  assert.equal(find(result, 'app matches receipt').ok, null, 'no receipt yet: informational');
  removeTemp(home);
});

test('doctor passes the self-test for a fresh install and notices a hand edit afterwards', async () => {
  const home = temp();
  install({ home, skipRuntime: true, clients: 'none' });
  let result = await doctor({ home });
  assert.equal(find(result, 'mcp self-test').ok, true, find(result, 'mcp self-test').detail);
  assert.equal(find(result, 'app matches receipt').ok, true);
  assert.match(find(result, 'install source').detail, /^git [0-9a-f]{7}/);
  fs.appendFileSync(path.join(home, 'app', 'src', 'version.mjs'), '\n// hand edit\n');
  result = await doctor({ home });
  assert.equal(find(result, 'app matches receipt').ok, false);
  assert.equal(result.ok, false);
  removeTemp(home);
});
