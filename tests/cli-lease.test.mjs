import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { main } from '../src/cli.mjs';
import { startFakeRuntime } from './helpers/fake-runtime.mjs';

test('lease acquire, a write and lease release from separate CLI calls hold one lease', async () => {
  // Owner checks as in the runtime: a write or a release by any other owner is refused.
  let holder = null;
  const runtime = await startFakeRuntime({
    handler: (operation, params, owner) => {
      if (operation === 'lease.acquire') {
        if (holder && holder !== owner) throw new Error(`LEASE_BUSY: held by ${holder}`);
        holder = owner;
        return { owner };
      }
      if (operation === 'lease.release') {
        if (holder && holder !== owner) throw new Error(`LEASE_BUSY: the lease belongs to ${holder}`);
        holder = null;
        return { released: true };
      }
      if (holder !== owner) throw new Error('LEASE_REQUIRED: acquire the write lease with the same owner first.');
      return { fieldOfView: params.fieldOfView };
    },
  });
  const envOwner = process.env.WARUDO_AGENT_BRIDGE_OWNER;
  delete process.env.WARUDO_AGENT_BRIDGE_OWNER;
  const write = process.stdout.write;
  const printed = [];
  process.stdout.write = (chunk) => { printed.push(String(chunk)); return true; };
  try {
    // The README's command-line example.
    const home = ['--home', runtime.home];
    const zoom = path.join(runtime.home, 'zoom.json');
    await fs.writeFile(zoom, '{"fieldOfView": 30}');
    const codes = [
      await main(['lease', 'acquire', '60', ...home]),
      await main(['call', 'camera.zoom', '--params-file', zoom, ...home]),
      await main(['lease', 'release', ...home]),
    ];
    assert.deepEqual(codes, [0, 0, 0], printed.join(''));
    assert.match(printed.join(''), /"fieldOfView": 30/);
    assert.equal(holder, null);
  } finally {
    process.stdout.write = write;
    if (envOwner === undefined) delete process.env.WARUDO_AGENT_BRIDGE_OWNER;
    else process.env.WARUDO_AGENT_BRIDGE_OWNER = envOwner;
    await runtime.stop();
  }
});
