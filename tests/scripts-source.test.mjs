import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// On Windows, Node 24.11's fs.rmSync ends the process (0xC0000409) for a path with CJK letters, such as a TEMP
// under a Korean or Japanese user name. CI paths are ASCII, so only a source check keeps it out of the scripts.
function scriptFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return scriptFiles(file);
    return /\.m?js$/.test(entry.name) ? [file] : [];
  });
}

test('scripts remove files without fs.rmSync', () => {
  const files = scriptFiles(path.join(root, 'scripts'));
  assert.ok(files.includes(path.join(root, 'scripts', 'lib', 'run-csharp.mjs')), 'the walk reaches scripts/lib');
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/\brmSync\s*\(/.test(text), false, `${path.relative(root, file)} calls rmSync`);
  }
});
