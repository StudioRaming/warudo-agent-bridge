import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const dir = new URL('../runtime/', import.meta.url);
const lines = fs.readdirSync(dir).filter((name) => name.endsWith('.cs')).flatMap((name) =>
  fs.readFileSync(new URL(name, dir), 'utf8').split(/\r?\n/).map((text, index) => ({ at: `runtime/${name}:${index + 1}`, text })));

test('runtime disposes every HumanPoseHandler it creates', () => {
  // HumanPoseHandler holds native memory and has no finalizer: a dropped handler leaked on every pose
  // get/set/save for as long as WARUDO ran. Handlers come only from PoseHandler, and each call is a using.
  const created = lines.filter(({ text }) => /\bnew HumanPoseHandler\(/.test(text));
  assert.equal(created.length, 1, `only PoseHandler creates handlers: ${created.map(({ at }) => at).join(', ')}`);
  const calls = lines.filter(({ text }) => /\bPoseHandler\(/.test(text) && !/\bstatic HumanPoseHandler PoseHandler\(/.test(text));
  assert.ok(calls.length >= 4, 'pose get, set, save and the wait after set each take a handler');
  for (const { at, text } of calls) assert.match(text, /\busing \(var \w+ = PoseHandler\(/, `${at} creates a handler outside a using: ${text.trim()}`);
});
