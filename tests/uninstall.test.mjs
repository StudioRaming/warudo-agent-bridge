import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { uninstall } from '../src/install.mjs';
import { main } from '../src/cli.mjs';

test('uninstall --purge returns its report when the home was never created', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-uninstall-'));
  try {
    const home = path.join(scratch, 'never-installed');
    // An explicit, empty WARUDO folder and no clients: nothing is backed up, so nothing creates the home.
    const report = uninstall({ home, warudo: path.join(scratch, 'no-warudo'), clients: 'none', purge: true });
    assert.equal(report.purged, true);
    assert.equal(report.runtime, 'warudo-not-found');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('uninstall with an unknown client fails with exit code 1 instead of an uncaught error', async () => {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    assert.equal(await main(['uninstall', '--clients', 'foo']), 1);
  } finally {
    process.stderr.write = original;
  }
  assert.match(written.join(''), /uninstall failed: Unknown client\(s\): foo/);
});
