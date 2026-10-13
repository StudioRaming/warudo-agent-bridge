import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Checks on the runtime C# source for mistakes that compile fine and only show inside WARUDO.
const dir = new URL('../runtime/', import.meta.url);
const files = fs.readdirSync(dir).filter((name) => name.endsWith('.cs')).map((name) => ({ name, text: fs.readFileSync(new URL(name, dir), 'utf8') }));
const lines = files.flatMap(({ name, text }) => text.split(/\r?\n/).map((line, index) => ({ at: `runtime/${name}:${index + 1}`, text: line })));

// Splits the arguments of the call whose '(' is at open, skipping strings, chars and nested brackets.
function callArguments(text, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") {
      const verbatim = text[i - 1] === '@';
      for (i++; i < text.length; i++) {
        if (verbatim && text[i] === '"' && text[i + 1] === '"') i++;
        else if (!verbatim && text[i] === '\\') i++;
        else if (text[i] === c) break;
      }
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) { args.push(text.slice(start, i).trim()); return args; }
    } else if (c === ',' && depth === 1) { args.push(text.slice(start, i).trim()); start = i + 1; }
  }
  throw new Error('unbalanced call');
}

test('runtime disposes every HumanPoseHandler it creates', () => {
  // HumanPoseHandler holds native memory and has no finalizer: a dropped handler leaked on every pose
  // get/set/save for as long as WARUDO ran. Handlers come only from PoseHandler, and each call is a using.
  const created = lines.filter(({ text }) => /\bnew HumanPoseHandler\(/.test(text));
  assert.equal(created.length, 1, `only PoseHandler creates handlers: ${created.map(({ at }) => at).join(', ')}`);
  const calls = lines.filter(({ text }) => /\bPoseHandler\(/.test(text) && !/\bstatic HumanPoseHandler PoseHandler\(/.test(text));
  assert.ok(calls.length >= 4, 'pose get, set, save and the wait after set each take a handler');
  for (const { at, text } of calls) assert.match(text, /\busing \(var \w+ = PoseHandler\(/, `${at} creates a handler outside a using: ${text.trim()}`);
});

test('runtime error codes are not wrapped around an inner exception', () => {
  // The reply carries e.GetBaseException().Message, which skips to the innermost exception: PATCH_FAILED and
  // PARTIAL_ROLLBACK (with before= and rollbackFailures=) reached the client as the bare WARUDO error.
  const coded = [];
  for (const { name, text } of files) {
    for (const match of text.matchAll(/throw new [\w.]*Exception\(/g)) {
      const args = callArguments(text, match.index + match[0].length - 1);
      if (!/"[A-Z][A-Z0-9_]+: /.test(args[0])) continue;
      coded.push(args);
      const line = text.slice(0, match.index).split('\n').length;
      assert.ok(!(args.length > 1 && /^[A-Za-z_]\w*$/.test(args.at(-1))), `runtime/${name}:${line} passes ${args.at(-1)} as an inner exception`);
    }
  }
  assert.ok(coded.some((args) => args[0].includes('PATCH_FAILED: ')), 'the asset/node patch failure is among the coded throws');
});
