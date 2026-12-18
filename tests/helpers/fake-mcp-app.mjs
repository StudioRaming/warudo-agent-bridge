import fs from 'node:fs';
import path from 'node:path';

// A tiny stand-in for an installed app: <home>/app/bin/warudo-agent-bridge.mjs speaking just enough
// line-delimited MCP for the doctor self-test. Modes: 'ok', 'no-cache' (the 2026-07 regression:
// tools/list lacks ttlMs and cacheScope) and 'hang' (never answers). The child writes its pid to
// <home>/fake-pid.txt so a test can prove it was killed.
const SERVER = (mode) => `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
fs.writeFileSync(path.join(process.env.WARUDO_AGENT_BRIDGE_HOME, 'fake-pid.txt'), String(process.pid));
const mode = ${JSON.stringify(mode)};
if (mode === 'hang') setInterval(() => {}, 1000);
else readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'tools/list') {
    const cache = mode === 'no-cache' ? {} : { ttlMs: 0, cacheScope: 'private' };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', ...cache, tools: [{ name: 'warudo_status' }] } }) + '\\n');
  } else if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18' } }) + '\\n');
  }
});
`;

export function writeFakeApp(home, mode) {
  const bin = path.join(home, 'app', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'warudo-agent-bridge.mjs'), SERVER(mode));
  fs.writeFileSync(path.join(home, 'app', 'package.json'), JSON.stringify({ name: 'fake', version: '0.2.0' }));
  return path.join(bin, 'warudo-agent-bridge.mjs');
}

export const fakePidOf = (home) => Number(fs.readFileSync(path.join(home, 'fake-pid.txt'), 'utf8'));

export function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
