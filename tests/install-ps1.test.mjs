import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTemp } from './helpers/temp.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'install.ps1');
const windowsOnly = { skip: process.platform !== 'win32' && 'install.ps1 is Windows PowerShell only' };
const INSTALL = ['--yes', '@studioraming/warudo-agent-bridge@latest', 'install'];
// Prints its arguments instead of installing. Non-ASCII is printed as \u escapes, so the console code page
// cannot change what the test reads back.
const STUB = String.raw`console.log('NPX ' + JSON.stringify(process.argv.slice(2)).replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));` + '\n';

// Runs install.ps1 the way the one-liner does (its text as a script block, so no .ps1 file is loaded) under the
// Windows client default execution policy, Restricted. A temp folder first on PATH copies Node's layout: npx.ps1,
// which Restricted refuses to load, npx.cmd, and npm's npx-cli.js beside them (left out to model a volta or scoop
// shim). The stubs never install anything.
function npxArguments(invocation, { env = {}, npmBesideNpx = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-install-ps1-'));
  try {
    fs.writeFileSync(path.join(dir, 'npx-stub.cjs'), STUB);
    fs.writeFileSync(path.join(dir, 'npx.cmd'), '@node "%~dp0npx-stub.cjs" %*\r\n');
    fs.writeFileSync(path.join(dir, 'npx.ps1'), "[Console]::Out.WriteLine('NPX-PS1')\r\n");
    if (npmBesideNpx) {
      fs.mkdirSync(path.join(dir, 'node_modules', 'npm', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js'), STUB);
    }
    const cleanEnv = { ...process.env, ...env };
    for (const key of ['WARUDO_PATH', 'WARUDO_AGENT_BRIDGE_SOURCE', ...(env.WARUDO_AGENT_BRIDGE_CLIENTS ? [] : ['WARUDO_AGENT_BRIDGE_CLIENTS'])]) delete cleanEnv[key];
    const pathKey = Object.keys(cleanEnv).find((key) => key.toLowerCase() === 'path') || 'Path';
    cleanEnv[pathKey] = `${dir}${path.delimiter}${cleanEnv[pathKey] || ''}`;
    const command = `& ([scriptblock]::Create((Get-Content -Raw -LiteralPath '${SCRIPT.replace(/'/g, "''")}'))) ${invocation}`;
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Restricted', '-Command', command], { env: cleanEnv, encoding: 'utf8' });
    const line = output.split(/\r?\n/).find((value) => value.startsWith('NPX '));
    assert.ok(line, `install.ps1 did not reach npx:\n${output}`);
    return JSON.parse(line.slice(4));
  } finally {
    removeTemp(dir);
  }
}

test('install.ps1 reaches npx under the Restricted execution policy', windowsOnly, () => {
  // & npx resolved to npx.ps1, which Restricted (the Windows client default) refuses to load, so the
  // one-liner stopped before installing anything on a PC where nobody had changed the policy.
  assert.deepEqual(npxArguments(''), INSTALL);
  assert.deepEqual(npxArguments('', { npmBesideNpx: false }), INSTALL, 'a shim without npm beside it is called directly');
});

test('install.ps1 keeps a -Warudo folder name intact, including characters cmd.exe would change', windowsOnly, () => {
  // The default Steam path has spaces and parentheses; & ^ and %NAME% are legal in folder names and npx.cmd
  // (cmd.exe) cut or expanded them when the value had no space.
  for (const folder of ['C:\\Program Files (x86)\\Steam\\steamapps\\common\\Warudo', 'D:\\게임 라이브러리\\Warudo', 'D:\\A&B^C\\50%PATH%\\Warudo']) {
    assert.deepEqual(npxArguments(`-Warudo '${folder}'`), [...INSTALL, '--warudo', folder]);
  }
  // Tab completion ends a folder with \. Windows PowerShell 5.1 then passes "D:\Steam Library\Warudo\" and node
  // reads the final \" as a literal quote.
  assert.deepEqual(npxArguments("-Warudo 'D:\\Steam Library\\Warudo\\'"), [...INSTALL, '--warudo', 'D:\\Steam Library\\Warudo']);
});

test('install.ps1 passes -Clients a,b to the CLI as one comma-separated value', windowsOnly, () => {
  // The header documents .\install.ps1 -Clients claude-code,codex. PowerShell parses that as an
  // array, and a [string] parameter joined it with a space, which the CLI rejects as one unknown client.
  assert.deepEqual(npxArguments('-Clients claude-code,codex'), [...INSTALL, '--clients', 'claude-code,codex']);
  assert.deepEqual(npxArguments('', { env: { WARUDO_AGENT_BRIDGE_CLIENTS: 'claude-code,codex' } }), [...INSTALL, '--clients', 'claude-code,codex']);
});
