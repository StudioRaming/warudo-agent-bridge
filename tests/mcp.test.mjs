import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer, LEGACY_VERSIONS, MODERN_VERSIONS } from '../src/mcp-server.mjs';
import { TOOLS } from '../src/tools.mjs';
import { startFakeRuntime } from './helpers/fake-runtime.mjs';

const META = (version = MODERN_VERSIONS[0]) => ({ _meta: { 'io.modelcontextprotocol/protocolVersion': version } });
const call = (server, id, method, params) => server.handle({ jsonrpc: '2.0', id, method, params });

test('legacy initialize echoes a supported version and falls back to the newest legacy one', async () => {
  const server = createServer({ home: 'unused' });
  const known = await call(server, 1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  assert.equal(known.result.protocolVersion, '2025-06-18');
  assert.equal(known.result.serverInfo.name, 'warudo-agent-bridge');
  const unknown = await call(server, 2, 'initialize', { protocolVersion: '1999-01-01' });
  assert.equal(unknown.result.protocolVersion, LEGACY_VERSIONS[0]);
  assert.equal(known.result.resultType, undefined, 'legacy results carry no resultType');
});

test('modern requests get resultType, discovery, and a -32022 error for unsupported versions', async () => {
  const server = createServer({ home: 'unused' });
  const discover = await call(server, 1, 'server/discover', META());
  assert.equal(discover.result.resultType, 'complete');
  assert.deepEqual(discover.result.supportedVersions, [...MODERN_VERSIONS, ...LEGACY_VERSIONS]);
  assert.equal(discover.result._meta['io.modelcontextprotocol/serverInfo'].name, 'warudo-agent-bridge');
  const bad = await call(server, 2, 'tools/list', META('1900-01-01'));
  assert.equal(bad.error.code, -32022);
  assert.equal(bad.error.data.requested, '1900-01-01');
  assert.ok(bad.error.data.supported.includes(MODERN_VERSIONS[0]));
});

test('notifications never get a reply and unknown methods and tools are protocol errors', async () => {
  const server = createServer({ home: 'unused' });
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } }), null);
  assert.equal((await call(server, 1, 'no/such/method', {})).error.code, -32601);
  assert.equal((await call(server, 2, 'tools/call', { name: 'warudo_nope', arguments: {} })).error.code, -32602);
});

test('modern list results carry ttlMs and cacheScope; legacy list results do not', async () => {
  const server = createServer({ home: 'unused' });
  const lists = [
    ['tools/list', 'tools'],
    ['prompts/list', 'prompts'],
    ['resources/list', 'resources'],
    ['resources/templates/list', 'resourceTemplates'],
  ];
  for (const [method, key] of lists) {
    const modern = (await call(server, 1, method, META())).result;
    assert.equal(modern.resultType, 'complete', `${method} modern resultType`);
    assert.equal(typeof modern.ttlMs, 'number', `${method} needs a number ttlMs`);
    assert.ok(modern.ttlMs >= 0, `${method} ttlMs must be >= 0`);
    assert.ok(['public', 'private'].includes(modern.cacheScope), `${method} cacheScope must be public or private`);
    assert.ok(Array.isArray(modern[key]), `${method} keeps its ${key} array`);
    const legacy = (await call(server, 2, method, {})).result;
    assert.equal('ttlMs' in legacy, false, `${method} legacy reply must not add ttlMs`);
    assert.equal('cacheScope' in legacy, false, `${method} legacy reply must not add cacheScope`);
  }
});

test('every tool is well formed for strict MCP clients', async () => {
  const server = createServer({ home: 'unused' });
  const { result } = await call(server, 1, 'tools/list', {});
  const names = new Set();
  for (const tool of result.tools) {
    assert.match(tool.name, /^warudo_[a-z0-9_]+$/);
    assert.ok(!names.has(tool.name), `duplicate tool ${tool.name}`);
    names.add(tool.name);
    assert.ok(tool.title && tool.description.length > 20, `${tool.name} needs a title and description`);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const key of tool.inputSchema.required) assert.ok(key in tool.inputSchema.properties, `${tool.name} requires unknown ${key}`);
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
  }
  assert.equal(result.tools.length, TOOLS.length);
});

// The runtime only checks the arguments it reads, so "pos" for "position" moved nothing and still came back with
// before/after as if it had worked.
test('misspelled and missing arguments are refused before the runtime sees the call', async () => {
  for (const tool of TOOLS) {
    const { properties = {}, required = [] } = tool.inputSchema;
    assert.deepEqual(required.filter((key) => !Object.hasOwn(properties, key)), [], `${tool.name} requires an argument it does not define`);
  }
  const runtime = await startFakeRuntime({ handler: () => ({}) });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000 });
    const typo = await call(server, 1, 'tools/call', { name: 'warudo_asset_transform', arguments: { assetId: 'a', pos: [0, 1, 0] } });
    assert.equal(typo.result.isError, true);
    assert.match(typo.result.content[0].text, /Unknown argument pos for warudo_asset_transform/);
    const missing = await call(server, 2, 'tools/call', { name: 'warudo_camera_zoom', arguments: {} });
    assert.equal(missing.result.isError, true);
    assert.match(missing.result.content[0].text, /Missing required argument fieldOfView/);
    assert.deepEqual(runtime.seen, []);
  } finally {
    await runtime.stop();
  }
});

test('a write takes the free lease automatically and retries once', async () => {
  let leaseOwner = null;
  const runtime = await startFakeRuntime({
    handler: (op, params, owner) => {
      if (op === 'lease.acquire') { leaseOwner = owner; return { leaseOwner }; }
      if (op === 'camera.zoom') {
        if (leaseOwner !== owner) throw new Error('LEASE_REQUIRED: acquire the write lease first.');
        return { after: params.fieldOfView };
      }
      return {};
    },
  });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000 });
    const reply = await call(server, 1, 'tools/call', { name: 'warudo_camera_zoom', arguments: { fieldOfView: 35 } });
    assert.equal(reply.result.isError, false);
    assert.deepEqual(JSON.parse(reply.result.content[0].text), { after: 35 });
    assert.deepEqual(runtime.seen.map((r) => r.operation), ['camera.zoom', 'lease.acquire', 'camera.zoom']);
  } finally {
    await runtime.stop();
  }
});

test('a set retried after an interrupted run says its before may already hold the new values', async () => {
  let attempts = 0;
  const runtime = await startFakeRuntime({
    handler: (op, params) => {
      if (op !== 'asset.patch') return {};
      attempts += 1;
      // The first run applied the change, then the bridge reloaded before it could answer.
      if (attempts === 1) throw new Error('INTERRUPTED: the bridge reloaded while the request was running.');
      return { before: params.fields, after: params.fields };
    },
  });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000 });
    const reply = await call(server, 1, 'tools/call', { name: 'warudo_asset_patch', arguments: { assetId: '0d7c3c52-3f5e-4a43-9d7e-3f2b4c1a9e10', fields: { Enabled: false } } });
    assert.equal(reply.result.isError, false);
    const data = JSON.parse(reply.result.content[0].text);
    assert.equal(attempts, 2, 'asset.patch is an absolute-value write, so it is retried once');
    assert.equal(data.retriedAfterUnknown, true);
    assert.match(data.beforeNote, /before may show the new values/);
  } finally {
    await runtime.stop();
  }
});

test('a lease held by another agent is surfaced, not overridden', async () => {
  const runtime = await startFakeRuntime({
    handler: (op) => {
      if (op === 'lease.acquire') throw new Error('LEASE_BUSY: held by agent-b');
      throw new Error('LEASE_REQUIRED: acquire the write lease first.');
    },
  });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000 });
    const reply = await call(server, 1, 'tools/call', { name: 'warudo_asset_enabled', arguments: { assetId: 'x', enabled: false } });
    assert.equal(reply.result.isError, true);
    assert.equal(JSON.parse(reply.result.content[0].text).code, 'LEASE_BUSY');
    const noAuto = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000, autoLease: false });
    const manual = await call(noAuto, 2, 'tools/call', { name: 'warudo_asset_enabled', arguments: { assetId: 'x', enabled: false } });
    assert.equal(JSON.parse(manual.result.content[0].text).code, 'LEASE_REQUIRED');
  } finally {
    await runtime.stop();
  }
});

test('plugin settings tools: reads need no lease, a patch takes it, ids are required', async () => {
  const byName = Object.fromEntries(TOOLS.map((tool) => [tool.name, tool]));
  assert.equal(byName.warudo_plugin_list.needsLease, false);
  assert.equal(byName.warudo_plugin_fields.needsLease, false);
  assert.equal(byName.warudo_plugin_patch.needsLease, true);
  assert.deepEqual(byName.warudo_plugin_fields.inputSchema.required, ['pluginId']);
  assert.deepEqual(byName.warudo_plugin_patch.inputSchema.required, ['pluginId', 'fields']);
  assert.ok('pluginId' in byName.warudo_trigger_invoke.inputSchema.properties, 'trigger must accept a plugin');
  // The description is what tells an agent that a render-pipeline switch is not guaranteed to be reported as a restart.
  assert.match(byName.warudo_plugin_patch.description, /restart/i);

  let leaseOwner = null;
  const runtime = await startFakeRuntime({
    handler: (op, params, owner) => {
      if (op === 'lease.acquire') { leaseOwner = owner; return { leaseOwner }; }
      if (op === 'plugin.patch') {
        if (leaseOwner !== owner) throw new Error('LEASE_REQUIRED: acquire the write lease first.');
        return { before: { Enabled: true }, after: params.fields, persisted: true, restartReported: false };
      }
      return [];
    },
  });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000 });
    await call(server, 1, 'tools/call', { name: 'warudo_plugin_list', arguments: { query: 'nilo' } });
    await call(server, 2, 'tools/call', { name: 'warudo_plugin_fields', arguments: { pluginId: 'Warudo.NiloToon' } });
    assert.deepEqual(runtime.seen.map((r) => r.operation), ['plugin.list', 'plugin.fields']);
    const patched = await call(server, 3, 'tools/call', { name: 'warudo_plugin_patch', arguments: { pluginId: 'Warudo.NiloToon', fields: { Enabled: false } } });
    assert.equal(patched.result.isError, false);
    assert.deepEqual(JSON.parse(patched.result.content[0].text).after, { Enabled: false });
    assert.deepEqual(runtime.seen.slice(2).map((r) => r.operation), ['plugin.patch', 'lease.acquire', 'plugin.patch']);
  } finally {
    await runtime.stop();
  }
});

test('plugin patch: a failed save keeps the result ok and the warning and restore reach the agent', async () => {
  const byName = Object.fromEntries(TOOLS.map((tool) => [tool.name, tool]));
  assert.match(byName.warudo_plugin_patch.description, /restore/);
  assert.match(byName.warudo_plugin_patch.description, /NOT restored by scene snapshots/);
  assert.match(byName.warudo_plugin_patch.description, /top-level unrestorable key/);
  assert.equal(byName.warudo_plugin_patch.inputSchema.properties.allowUnrestorable.type, 'boolean');
  assert.match(byName.warudo_plugin_patch.description, /UNRESTORABLE/);
  assert.match(byName.warudo_plugin_patch.description, /restore is omitted/);
  assert.match(byName.warudo_plugin_patch.description, /never take the newest record/);
  const warning = 'PERSIST_FAILED: live value changed but not saved; it reverts on restart';
  const runtime = await startFakeRuntime({
    handler: (op, params) => (op === 'plugin.patch'
      ? { before: { Enabled: true }, after: params.fields, persisted: false, persistError: 'disk full', warning, restore: { pluginId: params.pluginId, fields: { Enabled: true } }, restoreRecord: 'runtime/snapshots/abc.plugin.json', unrestorable: ['Token'] }
      : { leaseOwner: 'agent-a' }),
  });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000 });
    const patched = await call(server, 1, 'tools/call', { name: 'warudo_plugin_patch', arguments: { pluginId: 'Warudo.NiloToon', fields: { Enabled: false } } });
    assert.equal(patched.result.isError, false);
    const data = JSON.parse(patched.result.content[0].text);
    assert.equal(data.warning, warning);
    assert.deepEqual(data.restore, { pluginId: 'Warudo.NiloToon', fields: { Enabled: true } });
    assert.equal(data.restoreRecord, 'runtime/snapshots/abc.plugin.json');
    assert.deepEqual(data.unrestorable, ['Token']);
  } finally {
    await runtime.stop();
  }
});

test('captures come back as image content and structured content follows the negotiated version', async () => {
  const runtime = await startFakeRuntime({
    handler: async (op) => {
      if (op !== 'camera.capture') return { ok: 1 };
      const file = path.join(runtime.root, 'evidence', 'cap.png');
      await fs.writeFile(file, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      return { path: file, width: 1, height: 1 };
    },
  });
  try {
    const server = createServer({ home: runtime.home, timeoutMs: 3000 });
    await call(server, 0, 'initialize', { protocolVersion: '2024-11-05' });
    const old = await call(server, 1, 'tools/call', { name: 'warudo_camera_capture', arguments: {} });
    assert.equal(old.result.content[1].type, 'image');
    assert.equal(old.result.content[1].mimeType, 'image/png');
    assert.equal(old.result.structuredContent, undefined);
    await call(server, 2, 'initialize', { protocolVersion: '2025-06-18' });
    const newer = await call(server, 3, 'tools/call', { name: 'warudo_status', arguments: {} });
    assert.deepEqual(newer.result.structuredContent, { ok: 1 });
    const modern = await call(server, 4, 'tools/call', { name: 'warudo_status', arguments: {}, ...META() });
    assert.equal(modern.result.resultType, 'complete');
    assert.deepEqual(modern.result.structuredContent, { ok: 1 });
  } finally {
    await runtime.stop();
  }
});

test('asset_wait_loaded polls until the asset is active with a GameObject', async () => {
  let polls = 0;
  const runtime = await startFakeRuntime({
    handler: (op) => {
      polls += 1;
      return { id: 'a', active: polls >= 3, gameObjectId: polls >= 3 ? 42 : null, source: 'character://data/Characters/x.vrm' };
    },
  });
  try {
    const server = createServer({ home: runtime.home, timeoutMs: 3000 });
    const reply = await call(server, 1, 'tools/call', { name: 'warudo_asset_wait_loaded', arguments: { assetId: 'a', source: 'character://data/Characters/x.vrm', timeoutMs: 5000 } });
    const data = JSON.parse(reply.result.content[0].text);
    assert.equal(data.loaded, true, reply.result.content[0].text);
    assert.ok(runtime.seen.every((r) => r.operation === 'asset.get'));
  } finally {
    await runtime.stop();
  }
});

test('the stdio entry point speaks JSON-RPC lines', async () => {
  const runtime = await startFakeRuntime();
  const bin = fileURLToPath(new URL('../bin/warudo-agent-bridge.mjs', import.meta.url));
  const child = spawn(process.execPath, [bin, 'mcp', '--home', runtime.home], { stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    const lines = [];
    child.stdout.setEncoding('utf8');
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) { lines.push(JSON.parse(buffer.slice(0, index))); buffer = buffer.slice(index + 1); }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'warudo_status', arguments: {} } })}\n`);
    // A cold node start on a loaded PC took 4-6 s here; the loop ends as soon as the replies arrive.
    const deadline = Date.now() + 20_000;
    while (lines.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(lines.length, 2, 'the notification must not produce output');
    assert.equal(lines[0].result.protocolVersion, '2025-11-25');
    assert.equal(lines[1].result.isError, false);
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.stdin.end();
    assert.equal(await exited, 0);
  } finally {
    child.kill();
    await runtime.stop();
  }
});

test('warudo_object_magica is a read-only tool that needs objectId and no lease', async () => {
  const tool = TOOLS.find((t) => t.name === 'warudo_object_magica');
  assert.equal(tool.operation, 'object.magica');
  assert.equal(tool.needsLease, false);
  const runtime = await startFakeRuntime({ handler: (op, params) => ({ clothCount: 0, objectId: params.objectId }) });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000 });
    const listed = (await call(server, 1, 'tools/list', {})).result.tools.find((t) => t.name === 'warudo_object_magica');
    assert.deepEqual(listed.inputSchema.required, ['objectId']);
    assert.equal(listed.annotations.readOnlyHint, true);
    const reply = await call(server, 2, 'tools/call', { name: 'warudo_object_magica', arguments: { objectId: 42 } });
    assert.equal(reply.result.isError, false);
    assert.deepEqual(JSON.parse(reply.result.content[0].text), { clothCount: 0, objectId: 42 });
    assert.deepEqual(runtime.seen.map((r) => [r.operation, r.params.objectId]), [['object.magica', 42]]);
  } finally {
    await runtime.stop();
  }
});

test('a server that took the lease gives it back when its client closes stdin', async () => {
  let lease = null;
  const runtime = await startFakeRuntime({
    handler: (op, params, owner) => {
      if (op === 'lease.acquire') { lease = owner; return { leaseOwner: lease }; }
      if (op === 'lease.release') { if (lease === owner) lease = null; return { leaseOwner: lease }; }
      if (op === 'camera.zoom') {
        if (lease !== owner) throw new Error('LEASE_REQUIRED: acquire the write lease first.');
        return { after: params.fieldOfView };
      }
      return {};
    },
  });
  const bin = fileURLToPath(new URL('../bin/warudo-agent-bridge.mjs', import.meta.url));
  const child = spawn(process.execPath, [bin, 'mcp', '--home', runtime.home], { stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'warudo_camera_zoom', arguments: { fieldOfView: 35 } } })}\n`);
    // A cold node start on a loaded PC took 4-6 s here; the loop ends as soon as the replies arrive.
    const deadline = Date.now() + 20_000;
    while (!output.includes('\n') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(JSON.parse(output.split('\n')[0]).result.isError, false);
    assert.notEqual(lease, null);
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.stdin.end();
    assert.equal(await exited, 0);
    // Before the fix the lease stayed with the closed server until it expired, so a restarted server got LEASE_BUSY.
    assert.deepEqual(runtime.seen.map((r) => r.operation), ['camera.zoom', 'lease.acquire', 'camera.zoom', 'lease.release']);
    assert.equal(lease, null);
  } finally {
    child.kill();
    await runtime.stop();
  }
});

test('a plugin patch interrupted by a reload is not retried, so before still holds the original value', async () => {
  const byName = Object.fromEntries(TOOLS.map((tool) => [tool.name, tool]));
  assert.equal(byName.warudo_plugin_patch.kind, 'write');
  assert.equal(byName.warudo_plugin_patch.annotations.idempotentHint, false);
  const runtime = await startFakeRuntime({
    handler: (op) => {
      if (op === 'plugin.patch') throw new Error('INTERRUPTED: the bridge reloaded while the request was running.');
      return {};
    },
  });
  try {
    const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 3000 });
    const reply = await call(server, 1, 'tools/call', { name: 'warudo_plugin_patch', arguments: { pluginId: 'Warudo.NiloToon', fields: { Enabled: false } } });
    assert.equal(reply.result.isError, true);
    const payload = JSON.parse(reply.result.content[0].text);
    const sent = runtime.seen.find((r) => r.operation === 'plugin.patch');
    assert.equal(payload.restoreRecord, `runtime/snapshots/${sent.requestId.replace(/-/g, '')}.plugin.json`, 'the error names the record of the request that was lost');
    assert.equal(runtime.seen.filter((r) => r.operation === 'plugin.patch').length, 1, 'plugin settings are saved to disk, so a second run would report the changed value as before');
  } finally {
    await runtime.stop();
  }
});

// README: "Changes with uncertain results do not auto-retry. Reads and absolute-value writes retry once across a reload."
// The server decides this from the tool kind (IDEMPOTENT_KINDS), so it is checked through createServer, not request().
test('after an INTERRUPTED answer a set tool is sent again and a write tool is not', async () => {
  for (const [name, args, retried] of [['warudo_camera_zoom', { fieldOfView: 35 }, true], ['warudo_asset_add', { typeId: 'x' }, false]]) {
    const runtime = await startFakeRuntime({ respond: false, handler: (op) => ({ done: op }) });
    runtime.control.interruptOnReload = true;
    try {
      setTimeout(async () => {
        await runtime.writeState({ sessionId: `reloaded-${name}` });
        runtime.control.respond = true;
      }, 300);
      const server = createServer({ home: runtime.home, owner: 'agent-a', timeoutMs: 10_000 });
      const reply = await call(server, 1, 'tools/call', { name, arguments: args });
      const payload = JSON.parse(reply.result.content[0].text);
      if (retried) {
        assert.equal(reply.result.isError, false, name);
        assert.deepEqual(payload, { done: 'camera.zoom' });
        assert.deepEqual(runtime.seen.map((r) => r.operation), ['camera.zoom', 'camera.zoom']);
      } else {
        assert.equal(reply.result.isError, true, name);
        assert.equal(payload.code, 'INTERRUPTED');
        assert.equal(payload.retrySafe, false);
        assert.deepEqual(runtime.seen.map((r) => r.operation), ['asset.add'], 'a change with an uncertain result is not repeated');
      }
    } finally {
      await runtime.stop();
    }
  }
});
