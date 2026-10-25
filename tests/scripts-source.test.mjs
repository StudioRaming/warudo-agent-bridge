import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// On Windows, Node 24.11's fs.rmSync ends the process (0xC0000409) for a path with CJK letters, such as a TEMP
// under a Korean or Japanese user name. CI paths are ASCII, so only a source check keeps it out of the scripts.
test('scripts remove files without fs.rmSync', () => {
  for (const name of fs.readdirSync(path.join(root, 'scripts'))) {
    const text = fs.readFileSync(path.join(root, 'scripts', name), 'utf8');
    assert.equal(/\brmSync\s*\(/.test(text), false, `${name} calls rmSync`);
  }
});
