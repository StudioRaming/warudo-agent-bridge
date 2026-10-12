import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { install, doctor, mcpSelfTest } from '../src/install.mjs';
import { writeFakeApp, fakePidOf, isAlive } from './helpers/fake-mcp-app.mjs';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wab-doctor-'));
const find = (result, name) => result.checks.find((check) => check.name === name);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitDead(pid) {
  for (let i = 0; i < 40 && isAlive(pid); i += 1) await sleep(50);
  return !isAlive(pid);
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
  fs.rmSync(home, { recursive: true, force: true });
});

test('self-test accepts a server with cache fields and a 2025-06-18 initialize', async () => {
  const home = temp();
  const entry = writeFakeApp(home, 'ok');
  const result = await mcpSelfTest(entry, { home });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(result.tools, ['warudo_status']);
  assert.ok(await waitDead(fakePidOf(home)));
  fs.rmSync(home, { recursive: true, force: true });
});

test('self-test gives up on a silent server at the timeout and kills it', async () => {
  const home = temp();
  const entry = writeFakeApp(home, 'hang');
  const started = Date.now();
  const result = await mcpSelfTest(entry, { home, timeoutMs: 700 });
  assert.equal(result.ok, false);
  assert.match(result.detail, /700 ms/);
  assert.ok(Date.now() - started < 4000);
  assert.ok(await waitDead(fakePidOf(home)), 'hung child was killed');
  fs.rmSync(home, { recursive: true, force: true });
});

test('doctor reports FAIL for the regressed app and exits not-ok', async () => {
  const home = temp();
  writeFakeApp(home, 'no-cache');
  const result = await doctor({ home });
  assert.equal(find(result, 'mcp self-test').ok, false);
  assert.equal(result.ok, false);
  assert.equal(find(result, 'app matches receipt').ok, null, 'no receipt yet: informational');
  fs.rmSync(home, { recursive: true, force: true });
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
  fs.rmSync(home, { recursive: true, force: true });
});
