import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerClient } from '../src/clients.mjs';

// A fake claude CLI: the bridge is already registered, remove works, add fails. PATH holds only the fake,
// so the real Claude Code CLI on this machine is never reached.
test('a failed claude mcp add after removing the old entry keeps a record and gives the command', { skip: process.platform !== 'win32' && 'the fake CLI is a .cmd shim' }, () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-claude-'));
  const savedPath = process.env.PATH;
  try {
    const log = path.join(scratch, 'calls.log');
    fs.writeFileSync(path.join(scratch, 'claude.cmd'), [
      '@echo off',
      `echo %* >> "${log}"`,
      'if "%1"=="--version" exit /b 0',
      'if "%2"=="get" (echo   Args: C:\\old\\warudo-agent-bridge.mjs mcp & exit /b 0)',
      'if "%2"=="add" (echo add failed 1>&2 & exit /b 1)',
      'exit /b 0',
      '',
    ].join('\r\n'));
    process.env.PATH = scratch;
    const backupDir = path.join(scratch, 'backups');
    const result = registerClient('claude-code', { command: 'node', args: ['C:\\new\\warudo-agent-bridge.mjs', 'mcp'] }, { backupDir });
    assert.equal(result.status, 'failed');
    assert.match(result.command, /^claude mcp add -s user warudo-agent-bridge -- node /);
    assert.match(result.note, /previous user-scope registration was removed/);
    assert.match(fs.readFileSync(path.join(backupDir, 'claude-code-mcp-get.txt'), 'utf8'), /Args: C:\\old\\warudo-agent-bridge\.mjs mcp/);
    assert.match(fs.readFileSync(log, 'utf8'), /mcp remove warudo-agent-bridge -s user/);
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('a successful re-registration says only the command was carried over and where the old entry is recorded', { skip: process.platform !== 'win32' && 'the fake CLI is a .cmd shim' }, () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-claude-'));
  const savedPath = process.env.PATH;
  try {
    fs.writeFileSync(path.join(scratch, 'claude.cmd'), [
      '@echo off',
      'if "%2"=="get" (echo   Environment: & echo     WARUDO_AGENT_BRIDGE_HOME=D:\\bridge & exit /b 0)',
      'exit /b 0',
      '',
    ].join('\r\n'));
    process.env.PATH = scratch;
    const backupDir = path.join(scratch, 'backups');
    const result = registerClient('claude-code', { command: 'node', args: ['C:\\new\\warudo-agent-bridge.mjs', 'mcp'] }, { backupDir });
    assert.equal(result.status, 'updated');
    assert.match(result.note, /Only the command was registered again/);
    assert.ok(result.note.includes(path.join(backupDir, 'claude-code-mcp-get.txt')));
    assert.match(fs.readFileSync(path.join(backupDir, 'claude-code-mcp-get.txt'), 'utf8'), /WARUDO_AGENT_BRIDGE_HOME=D:/);
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
