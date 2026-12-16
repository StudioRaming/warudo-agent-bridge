import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bundleRuntime } from '../src/runtime-bundle.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runtimeDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-bundle-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

// WARUDO compiles Playground scripts from text, so their code has no source-file name. Mono reads that name
// when a stack trace is built over the code (any exception WARUDO logs while the bridge is on the call stack)
// and the process dies on the missing value. A #line directive gives the lines a name.
test('every bundled source file starts with a #line directive naming it and its own line number', () => {
  const dir = runtimeDir({
    'AgentBridgePlugin.cs': 'using System;\nusing UnityEngine;\n\nnamespace Bridge\n{\n    class A { }\n}\n',
    'Zeta.cs': '// a comment\r\nusing System;\r\nnamespace Bridge\r\n{\r\n    class Z { }\r\n}\r\n',
  });
  const lines = bundleRuntime(dir, '9.9.9').split('\r\n');
  const a = lines.indexOf('// ---- AgentBridgePlugin.cs ----');
  assert.equal(lines[a + 1], '#line 4 "AgentBridgePlugin.cs"');
  assert.equal(lines[a + 2], 'namespace Bridge');
  const z = lines.indexOf('// ---- Zeta.cs ----');
  assert.equal(lines[z + 1], '#line 3 "Zeta.cs"');
  assert.equal(lines[z + 2], 'namespace Bridge');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('no code comes before the first #line directive', () => {
  const dir = runtimeDir({ 'AgentBridgePlugin.cs': 'using System;\nnamespace Bridge\n{\n    class A { }\n}\n' });
  const lines = bundleRuntime(dir, '9.9.9').split('\r\n');
  const first = lines.findIndex((line) => line.startsWith('#line '));
  assert.ok(first > 0);
  for (const line of lines.slice(0, first)) {
    assert.ok(line === '' || line.startsWith('//') || /^using\s+[A-Za-z0-9_.]+;$/.test(line), `unexpected line before #line: ${line}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the real runtime: one #line per source file, each pointing at that file\'s namespace line', () => {
  const dir = path.join(root, 'runtime');
  const sources = fs.readdirSync(dir).filter((name) => name.endsWith('.cs'));
  const lines = bundleRuntime(dir, '9.9.9').split('\r\n');
  const directives = lines.filter((line) => line.startsWith('#line '));
  assert.equal(directives.length, sources.length);
  for (const name of sources) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n').split('\n');
    const namespaceLine = text.findIndex((line) => /^namespace\s/.test(line)) + 1;
    assert.ok(directives.includes(`#line ${namespaceLine} "${name}"`), `${name}: expected #line ${namespaceLine}`);
  }
});
