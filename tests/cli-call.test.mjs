import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startFakeRuntime } from './helpers/fake-runtime.mjs';

const BIN = fileURLToPath(new URL('../bin/warudo-agent-bridge.mjs', import.meta.url));

// The CLI runs in a child process so the fake runtime keeps answering and heartbeating meanwhile.
function cli(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    // 'close', not 'exit': stdout can still hold data when 'exit' fires.
    child.on('close', (code) => resolve({ code, output: stdout ? JSON.parse(stdout) : null }));
    child.stdin.end(input);
  });
}

// Windows PowerShell writes UTF-8 with a BOM, and the CLI strips it with a regex that holds an
// invisible U+FEFF. --params-stdin had no test at all.
test('call reads params from stdin or a file, with or without a UTF-8 BOM', async () => {
  const runtime = await startFakeRuntime({ handler: () => ({}) });
  try {
    const options = ['--home', runtime.home, '--owner', 'cli-test'];
    assert.equal((await cli(['call', 'probe.stdin', '--params-stdin', ...options], '﻿{"name":"한글"}')).code, 0);
    const file = path.join(runtime.home, 'params.json');
    await fs.writeFile(file, '﻿{"count":1}');
    assert.equal((await cli(['call', 'probe.file', '--params-file', file, ...options])).code, 0);
    await fs.writeFile(file, '{"count":2}');
    assert.equal((await cli(['call', 'probe.file', '--params-file', file, ...options])).code, 0);
    assert.deepEqual(runtime.seen.map((r) => [r.operation, r.params]), [
      ['probe.stdin', { name: '한글' }],
      ['probe.file', { count: 1 }],
      ['probe.file', { count: 2 }],
    ]);
  } finally {
    await runtime.stop();
  }
});

// A script must be able to tell "never ran, safe to send again" (2) from "may have run, read the state back" (3).
test('call exit codes separate a refusal, a request that never ran, and one that may have run', async () => {
  const runtime = await startFakeRuntime({
    handler: (op) => {
      if (op === 'probe.refuse') throw new Error('NOPE: refused by the runtime');
      return {};
    },
  });
  try {
    const options = ['--home', runtime.home, '--owner', 'cli-test'];
    const ok = await cli(['call', 'probe.ok', '{}', ...options]);
    assert.equal(ok.code, 0);
    assert.equal(ok.output.ok, true);

    const refused = await cli(['call', 'probe.refuse', ...options]);
    assert.equal(refused.code, 1);
    assert.match(refused.output.error, /^NOPE:/);

    const badJson = await cli(['call', 'probe.never', '{oops', ...options]);
    assert.equal(badJson.code, 2);
    assert.equal(badJson.output.error.code, 'INVALID_JSON');

    const noBridge = await cli(['status', '--home', path.join(runtime.home, 'no-bridge-here'), '--owner', 'cli-test']);
    assert.equal(noBridge.code, 2);
    assert.equal(noBridge.output.error.code, 'BRIDGE_UNAVAILABLE');

    // The runtime claims the request and never answers: it may have run.
    runtime.control.respond = false;
    const silent = await cli(['call', 'probe.silent', '{}', '--timeout-ms', '1000', ...options]);
    assert.equal(silent.code, 3);
    assert.equal(silent.output.error.code, 'UNKNOWN');

    assert.deepEqual(runtime.seen.map((r) => r.operation), ['probe.ok', 'probe.refuse', 'probe.silent']);
  } finally {
    await runtime.stop();
  }
});
