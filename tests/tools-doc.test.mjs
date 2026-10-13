import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// docs:check keeps docs/TOOLS.md equal to the generator's output; this keeps that output readable as Markdown.
test('docs/TOOLS.md shows tool text verbatim: no raw HTML tags or stray backslash escapes', () => {
  const doc = fs.readFileSync(new URL('../docs/TOOLS.md', import.meta.url), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  // "Agent IK <chain>" was read as an HTML tag, so GitHub showed the anchor name as "Agent IK ".
  assert.deepEqual(doc.match(/<[A-Za-z/!?][^>\n]*>?/g) || [], [], 'raw "<" before a tag name');
  assert.ok(doc.includes('"Agent IK &lt;chain>"'), 'the IK anchor name is escaped');
  // Left: escapes the generator writes on purpose (an escaped backslash, a pipe inside a table cell).
  assert.deepEqual(doc.replace(/\\\\|\\\|/g, '').match(/\\[!-/:-@[-`{-~]/g) || [], [], 'backslash escape that would drop a character');
});
