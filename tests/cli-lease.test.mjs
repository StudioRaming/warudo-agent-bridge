import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { main } from '../src/cli.mjs';
import { startFakeRuntime } from './helpers/fake-runtime.mjs';

// Every CLI call is its own process. Each call used to get a new owner, so `lease acquire` then a write failed with
// LEASE_REQUIRED; a fixed shared owner fixed that but let a second terminal shorten or release the first one's lease.
test('CLI calls share a lease only through an owner name they all pass', async () => {
  // Owner checks as in the runtime: a write or a release by any other owner is refused.
  let holder = null;
  const sent = [];
  const runtime = await startFakeRuntime({
    handler: (operation, params, owner) => {
      sent.push(operation);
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
  const writeError = process.stderr.write;
  const printed = [];
  const hints = [];
  process.stdout.write = (chunk) => { printed.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { hints.push(String(chunk)); return true; };
  try {
    const home = ['--home', runtime.home];
    const zoom = path.join(runtime.home, 'zoom.json');
    await fs.writeFile(zoom, '{"fieldOfView": 30}');
    // The README's command-line example.
    const task = ['--owner', 'my-task'];
    assert.deepEqual([
      await main(['lease', 'acquire', '60', ...home, ...task]),
      await main(['call', 'camera.zoom', '--params-file', zoom, ...home, ...task]),
      await main(['lease', 'release', ...home, ...task]),
    ], [0, 0, 0], printed.join(''));
    assert.match(printed.join(''), /"fieldOfView": 30/);
    assert.equal(holder, null);

    // Lease commands without an owner name stop before reaching the bridge.
    sent.length = 0;
    assert.equal(await main(['lease', 'acquire', '60', ...home]), 2);
    assert.match(printed.at(-1), /OWNER_REQUIRED/);
    assert.deepEqual(sent, []);

    // Terminal A holds the lease; terminal B, with no owner name, can neither write under it nor release it.
    assert.equal(await main(['lease', 'acquire', '60', ...home, ...task]), 0);
    assert.equal(await main(['call', 'camera.zoom', '--params-file', zoom, ...home]), 1);
    assert.match(hints.join(''), /--owner NAME/);
    assert.equal(await main(['lease', 'release', ...home]), 2);
    assert.equal(holder, 'my-task');
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeError;
    if (envOwner === undefined) delete process.env.WARUDO_AGENT_BRIDGE_OWNER;
    else process.env.WARUDO_AGENT_BRIDGE_OWNER = envOwner;
    await runtime.stop();
  }
});
