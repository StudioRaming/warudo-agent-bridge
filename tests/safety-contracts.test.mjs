import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../src/mcp-server.mjs';
import { request } from '../src/transport.mjs';
import { startFakeRuntime, deadPid } from './helpers/fake-runtime.mjs';

const call = (server, id, name, args) => server.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const payload = (reply) => JSON.parse(reply.result.content[0].text);

for (const [label, change] of [
  ['the bridge stops', async () => ({ stopped: true })],
  ['the WARUDO process dies', async () => ({ pid: await deadPid() })],
]) {
  test(`when ${label} while a request waits unclaimed, it is NOT_EXECUTED without waiting out the timeout`, async () => {
    const runtime = await startFakeRuntime({ claim: false });
    try {
      const overrides = await change();
      setTimeout(() => runtime.writeState(overrides), 300);
      const started = Date.now();
      await assert.rejects(request('camera.zoom', {}, { home: runtime.home, owner: 'tester', timeoutMs: 30_000, retry: false }), (e) => e.code === 'NOT_EXECUTED');
      assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
    } finally {
      await runtime.stop();
    }
  });
}

test('a reply whose requestId differs from the request is refused, not returned', async () => {
  const runtime = await startFakeRuntime();
  try {
    const requestId = 'a'.repeat(32);
    await fs.writeFile(path.join(runtime.root, 'responses', `${requestId}.json`), JSON.stringify({ requestId: 'b'.repeat(32), ok: true, data: { other: true } }));
    await assert.rejects(request('scene.get', {}, { home: runtime.home, owner: 'tester', requestId, timeoutMs: 1000 }), (e) => e.code === 'RESPONSE_MALFORMED');
    assert.equal(runtime.seen.length, 0);
  } finally {
    await runtime.stop();
  }
});

test('a requestId that is not a UUID is refused before anything is written', async () => {
  const runtime = await startFakeRuntime({ claim: false });
  try {
    // The id names the request and response files, so a path in it would write outside the mailbox.
    await assert.rejects(request('scene.get', {}, { home: runtime.home, owner: 'tester', requestId: '../escape', timeoutMs: 1000 }), (e) => e.code === 'INVALID_REQUEST_ID');
    assert.deepEqual(await fs.readdir(path.join(runtime.root, 'requests')), []);
    await assert.rejects(fs.access(path.join(runtime.root, 'escape.json')));
  } finally {
    await runtime.stop();
  }
});

test('an UNKNOWN outcome tells the agent the call is not safe to repeat', async () => {
  const runtime = await startFakeRuntime({ respond: false });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 1000 });
    // A relative pan, so a second run would move the camera twice.
    const reply = await call(server, 1, 'warudo_camera_pan', { delta: [0.1, 0, 0] });
    assert.equal(reply.result.isError, true);
    assert.equal(payload(reply).code, 'UNKNOWN');
    assert.equal(payload(reply).retrySafe, false);
    assert.equal(runtime.seen.length, 1, 'a write with an unknown outcome is not sent again');
  } finally {
    await runtime.stop();
  }
});

test('a capture path outside the evidence folder is refused, not read back', async () => {
  const runtime = await startFakeRuntime({
    handler: async (op) => {
      const file = path.join(runtime.home, 'outside.png');
      await fs.writeFile(file, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      return op === 'camera.capture' ? { path: file, width: 1, height: 1 } : {};
    },
  });
  try {
    const server = createServer({ home: runtime.home, timeoutMs: 3000 });
    const reply = await call(server, 1, 'warudo_camera_capture', {});
    assert.equal(reply.result.isError, true);
    assert.equal(payload(reply).code, 'EVIDENCE_PATH_REJECTED');
    assert.ok(!reply.result.content.some((item) => item.type === 'image'));
  } finally {
    await runtime.stop();
  }
});
