import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cmdPath, writeLaunchers } from '../src/install.mjs';
import { removeTemp } from './helpers/temp.mjs';

test('a non-ASCII path goes into a .cmd launcher through an environment variable', () => {
  const env = { USERPROFILE: 'C:\\Users\\라밍', LOCALAPPDATA: 'C:\\Users\\라밍\\AppData\\Local' };
  assert.equal(cmdPath('C:\\Program Files\\nodejs\\node.exe', env), 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(cmdPath('C:\\100%\\node.exe', env), 'C:\\100%%\\node.exe', '% is literal in a batch file only when doubled');
  assert.equal(cmdPath('C:\\Users\\라밍\\AppData\\Local\\fnm\\node.exe', env), '%LOCALAPPDATA%\\fnm\\node.exe', 'the closest variable wins');
  assert.equal(cmdPath('C:\\Users\\라밍\\.warudo-agent-bridge\\app\\bin\\x.mjs', env), '%USERPROFILE%\\.warudo-agent-bridge\\app\\bin\\x.mjs');
  assert.equal(cmdPath('C:\\Users\\라밍\\노드\\node.exe', env, 'FALLBACK'), 'FALLBACK', 'no variable leaves only ASCII');
});

// Before the fix the launcher held the UTF-8 path, which cmd.exe read in the OEM code page:
// "Cannot find module 'C:\...\?쇰컢 ??bin\...'" for a home under a Korean user name.
test('launchers in a non-ASCII home start the CLI with the arguments intact', { skip: process.platform !== 'win32' && 'cmd.exe launchers' }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-launch-'));
  try {
    const home = path.join(base, '라밍 홈');
    const entry = path.join(home, 'app', 'bin', 'warudo-agent-bridge.mjs');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    const run = (env) => {
      writeLaunchers(home, env);
      const launcher = path.join(home, 'bin', 'warudo-agent.cmd');
      assert.match(fs.readFileSync(launcher, 'latin1'), /^[\x00-\x7f]*$/, 'the launcher holds only ASCII');
      const result = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${launcher}" status "two words""`], { encoding: 'utf8', windowsVerbatimArguments: true, env: { ...process.env, ...env } });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout.trim());
    };
    assert.deepEqual(run({ USERPROFILE: home }), ['status', 'two words'], 'through %USERPROFILE%');
    assert.deepEqual(run({ USERPROFILE: '', LOCALAPPDATA: '', APPDATA: '' }), ['status', 'two words'], 'through the launcher folder');
  } finally {
    removeTemp(base);
  }
});
