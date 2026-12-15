import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, MODERN_VERSIONS } from '../src/mcp-server.mjs';
import { startFakeRuntime } from './helpers/fake-runtime.mjs';

const call = (server, id, name, args) => server.handle({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_VERSIONS[0] } },
});
const payload = (reply) => JSON.parse(reply.result.content[0].text);

// A runtime that holds the lease for whoever asked first, like the real one.
function leasedHandler(extra) {
  let leaseOwner = null;
  return (op, params, owner) => {
    if (op === 'status') return { version: 'test', features: ['claim', 'scene-link', 'node-add'] };
    if (op === 'lease.acquire') { leaseOwner = owner; return { leaseOwner }; }
    if (['scene.press', 'node.add', 'node.remove'].includes(op) && leaseOwner !== owner) throw new Error('LEASE_REQUIRED: acquire the write lease first.');
    return extra(op, params);
  };
}

test('scene_press and node_add send their arguments as given and need the write lease', async () => {
  const runtime = await startFakeRuntime({
    handler: leasedHandler((op, params) => ({ op, params })),
  });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000 });
    const press = await call(server, 1, 'warudo_scene_press', { scene: 2 });
    assert.equal(press.result.isError, false);
    assert.deepEqual(payload(press), { op: 'scene.press', params: { scene: 2 } });
    const add = await call(server, 2, 'warudo_node_add', { graphId: 'g1', typeId: 'T', name: 'n', x: 10, y: 20 });
    assert.equal(add.result.isError, false);
    assert.deepEqual(payload(add).params, { graphId: 'g1', typeId: 'T', name: 'n', x: 10, y: 20 });
    const ops = runtime.seen.map((r) => r.operation);
    assert.ok(ops.includes('lease.acquire'), 'a write takes the lease');
    assert.ok(ops.includes('scene.press') && ops.includes('node.add'));
  } finally {
    await runtime.stop();
  }
});

test('node_types is a read and needs no lease', async () => {
  const runtime = await startFakeRuntime({ handler: leasedHandler((op) => ({ total: 0, types: [], op })) });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000 });
    const reply = await call(server, 1, 'warudo_node_types', { query: 'Switch Scene' });
    assert.equal(reply.result.isError, false);
    assert.equal(runtime.seen.some((r) => r.operation === 'lease.acquire'), false);
  } finally {
    await runtime.stop();
  }
});

test('an older runtime without the features is reported, not called', async () => {
  const runtime = await startFakeRuntime({ handler: (op) => (op === 'status' ? { version: 'test', features: ['claim'] } : {}) });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000 });
    for (const [name, args] of [['warudo_scene_press', { scene: 1 }], ['warudo_node_add', { graphId: 'g', typeId: 'T' }]]) {
      const reply = await call(server, 1, name, args);
      assert.equal(reply.result.isError, true, name);
      assert.equal(payload(reply).code, 'RUNTIME_OUTDATED', name);
    }
    assert.equal(runtime.seen.some((r) => ['scene.press', 'node.add'].includes(r.operation)), false);
  } finally {
    await runtime.stop();
  }
});
