import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findWarudo } from '../src/warudo-locate.mjs';
import { removeTemp } from './helpers/temp.mjs';

function library(base, name, { executable }) {
  const root = path.join(base, name, 'steamapps', 'common', 'Warudo');
  fs.mkdirSync(path.join(root, 'Warudo_Data', 'StreamingAssets', 'Characters'), { recursive: true });
  if (executable) fs.writeFileSync(path.join(root, 'Warudo.exe'), '');
  return root;
}

test('an installed WARUDO wins over a folder an uninstall left in an earlier Steam library', (t) => {
  const saved = process.env.WARUDO_PATH;
  delete process.env.WARUDO_PATH;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-locate-'));
  t.after(() => {
    if (saved !== undefined) process.env.WARUDO_PATH = saved;
    removeTemp(base);
  });
  const steam = path.join(base, 'Steam');
  const leftover = library(base, 'Steam', { executable: false });
  const installed = library(base, 'Library', { executable: true });
  fs.writeFileSync(path.join(steam, 'steamapps', 'libraryfolders.vdf'),
    `"libraryfolders" { "0" { "path" "${steam.replace(/\\/g, '\\\\')}" } "1" { "path" "${path.join(base, 'Library').replace(/\\/g, '\\\\')}" } }`);

  assert.equal(findWarudo({ steamRoots: [steam] }).root, installed);

  // With no Warudo.exe anywhere the first folder is still reported, as before.
  removeTemp(path.join(installed, 'Warudo.exe'));
  assert.equal(findWarudo({ steamRoots: [steam] }).root, leftover);
});
