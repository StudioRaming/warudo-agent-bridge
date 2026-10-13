import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'install.ps1');

// Runs install.ps1 with npx replaced by a function (functions win over applications in PowerShell),
// so it prints the arguments the installer would pass instead of installing anything.
function npxArguments(invocation, env = {}) {
  const cleanEnv = { ...process.env, ...env };
  for (const key of ['WARUDO_PATH', 'WARUDO_AGENT_BRIDGE_SOURCE', ...(env.WARUDO_AGENT_BRIDGE_CLIENTS ? [] : ['WARUDO_AGENT_BRIDGE_CLIENTS'])]) delete cleanEnv[key];
  const command = [
    "function npx { [Console]::Out.WriteLine('NPX ' + (ConvertTo-Json -Compress -InputObject @($args))); $global:LASTEXITCODE = 0 }",
    `& '${SCRIPT.replace(/'/g, "''")}' ${invocation}`,
  ].join('; ');
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], { env: cleanEnv, encoding: 'utf8' });
  const line = output.split(/\r?\n/).find((value) => value.startsWith('NPX '));
  assert.ok(line, `install.ps1 did not reach npx:\n${output}`);
  return JSON.parse(line.slice(4));
}

test('install.ps1 passes -Clients a,b to the CLI as one comma-separated value', { skip: process.platform !== 'win32' && 'install.ps1 is Windows PowerShell only' }, () => {
  // The header documents .\install.ps1 -Clients claude-code,codex. PowerShell parses that as an
  // array, and a [string] parameter joined it with a space, which the CLI rejects as one unknown client.
  assert.deepEqual(npxArguments('-Clients claude-code,codex'), ['--yes', '@studioraming/warudo-agent-bridge@latest', 'install', '--clients', 'claude-code,codex']);
  assert.deepEqual(npxArguments('', { WARUDO_AGENT_BRIDGE_CLIENTS: 'claude-code,codex' }), ['--yes', '@studioraming/warudo-agent-bridge@latest', 'install', '--clients', 'claude-code,codex']);
});
