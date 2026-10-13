import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const tests = path.dirname(fileURLToPath(import.meta.url));

// On Windows, Node 24.11's fs.rmSync and 22.21's fs.cpSync end the process for a path with CJK letters, and CI
// paths are ASCII, so only a source check keeps them out of the tests. Use removeTemp from helpers/temp.mjs.
test('tests clean up without fs.rmSync or fs.cpSync', () => {
  const files = [...fs.readdirSync(tests).map((name) => path.join(tests, name)), ...fs.readdirSync(path.join(tests, 'helpers')).map((name) => path.join(tests, 'helpers', name))]
    .filter((file) => file.endsWith('.mjs'));
  const offenders = files.filter((file) => /\bfs\.(rmSync|cpSync)\s*\(/.test(fs.readFileSync(file, 'utf8'))).map((file) => path.relative(tests, file));
  assert.deepEqual(offenders, []);
});
