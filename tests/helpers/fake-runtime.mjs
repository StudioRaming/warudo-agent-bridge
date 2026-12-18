import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// A stand-in for the WARUDO runtime: same mailbox layout and claim protocol.
// handler(operation, params, owner) returns data or throws Error('CODE: message').
export async function startFakeRuntime({ protocol = 2, handler = () => ({}), claim = true, respond = true } = {}) {
  const control = { claim, respond };
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'wab-test-'));
  const root = path.join(home, 'runtime');
  for (const dir of ['requests', 'responses', 'evidence', 'snapshots']) await fs.mkdir(path.join(root, dir), { recursive: true });
  const state = { protocol, version: 'test', sessionId: crypto.randomUUID().replaceAll('-', ''), pid: process.pid, stopped: false };
  const seen = [];
  let running = true;

  // Like the real runtime (temp file + File.Replace): a reader never sees a half-written file.
  const writeAtomic = async (file, body) => {
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temp, body);
    // Windows refuses a rename over a file a reader has open (EPERM/EBUSY), so retry briefly instead of
    // failing the test on a reader that holds the file for a few ms.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.rename(temp, file);
        return;
      } catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 20) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  };
  const writeState = async (overrides = {}) => {
    Object.assign(state, overrides);
    await writeAtomic(path.join(root, 'state.json'), JSON.stringify({ ...state, heartbeatEpoch: Date.now() }));
  };
  await writeState();
  const heartbeat = setInterval(() => { if (running) writeState().catch(() => {}); }, 200);

  const loop = (async () => {
    while (running) {
      let entries = [];
      try { entries = (await fs.readdir(path.join(root, 'requests'))).filter((name) => name.endsWith('.json')); } catch { /* ignore */ }
      for (const name of entries) {
        if (!control.claim) continue;
        const file = path.join(root, 'requests', name);
        const claimed = file.replace(/\.json$/, '.claimed');
        try { await fs.rename(file, protocol >= 2 ? claimed : file); } catch { continue; }
        const body = JSON.parse(await fs.readFile(protocol >= 2 ? claimed : file, 'utf8'));
        seen.push(body);
        if (!control.respond) continue;
        let reply;
        try {
          // Like the real runtime: a request that fails its checks (older session, expired, malformed) never runs.
          checkRequest(name, body, state.sessionId, control);
          reply = { ok: true, data: await handler(body.operation, body.params, body.owner) };
        } catch (error) {
          reply = { ok: false, error: error.message };
        }
        await writeAtomic(path.join(root, 'responses', name), JSON.stringify({ requestId: body.requestId, sessionId: state.sessionId, operation: body.operation, owner: body.owner, ...reply }));
        await fs.rm(protocol >= 2 ? claimed : file, { force: true });
      }
      // Opt in with runtime.control.interruptOnReload = true; see recoverInterrupted below.
      if (control.interruptOnReload) await recoverInterrupted(root, state);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })();

  return {
    home, root, state, seen, writeState, control,
    async stop() {
      running = false;
      clearInterval(heartbeat);
      await loop;
      await fs.rm(home, { recursive: true, force: true });
    },
    freeze() { running = false; clearInterval(heartbeat); },
  };
}

export async function deadPid() {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', '0']);
  const pid = child.pid;
  await new Promise((resolve) => child.on('exit', resolve));
  return pid;
}

// The request checks of the real runtime, in its order and with its codes
// (runtime/AgentBridgePlugin.cs:201-217, ProcessRequest). The fake has no response-exists shortcut (line 202).
// control.expireNext = n makes the next n requests look older than 60 s, so REQUEST_EXPIRED can be tested without waiting.
function checkRequest(name, body, sessionId, control) {
  const malformed = (message) => new Error(`MALFORMED_REQUEST: ${message}`);
  const id = name.replace(/\.json$/, '');
  if (!/^[0-9a-f]{32}$/i.test(id)) throw malformed('request filename must be a GUID.');
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > 65536) throw new Error('REQUEST_TOO_LARGE: request exceeds 64 KiB.');
  const protocol = Number.isInteger(body.protocol) ? body.protocol : 0;
  if ((protocol !== 1 && protocol !== 2) || body.requestId !== id) throw malformed('protocol/requestId mismatch.');
  if (body.sessionId !== sessionId) throw new Error('STALE_SESSION: the bridge restarted; read status and send a new request.');
  const created = typeof body.createdUtc === 'string' ? Date.parse(body.createdUtc) : NaN;
  if (Number.isNaN(created)) throw malformed('createdUtc must be an ISO-8601 timestamp.');
  let now = Date.now();
  if (control.expireNext > 0) { control.expireNext -= 1; now += 120_000; }
  if (Math.abs(now - created) > 60_000) throw new Error('REQUEST_EXPIRED: request age exceeds 60 seconds.');
  const text = (value) => (value === undefined || value === null ? '' : String(value));
  if (!text(body.owner).trim() || text(body.owner).length > 128) throw malformed('owner must be 1..128 characters.');
  if (!text(body.operation).trim() || text(body.operation).length > 128) throw malformed('operation is required.');
  if ('params' in body && (body.params === null || typeof body.params !== 'object' || Array.isArray(body.params))) throw malformed('params must be an object.');
}

// A claimed request left by an older session was interrupted mid-run. The real runtime answers it when the new
// bridge starts (runtime/AgentBridgePlugin.cs:165-183, RecoverInterruptedRequests): "A request left claimed by a
// previous session was interrupted mid-run. Answer it so the waiting client learns the outcome is unknown instead
// of timing out." The reply has no operation or owner, and the claimed file is deleted afterwards.
async function recoverInterrupted(root, state) {
  let names = [];
  try { names = (await fs.readdir(path.join(root, 'requests'))).filter((name) => name.endsWith('.claimed')); } catch { return; }
  for (const name of names) {
    const claimed = path.join(root, 'requests', name);
    const id = name.replace(/\.claimed$/, '');
    let body;
    try { body = JSON.parse(await fs.readFile(claimed, 'utf8')); } catch { continue; }
    if (body.sessionId === state.sessionId) continue; // still running in this session
    const output = path.join(root, 'responses', `${id}.json`);
    if (/^[0-9a-f]{32}$/i.test(id) && !(await fs.access(output).then(() => true, () => false))) {
      const temporary = `${output}.${process.pid}.tmp`;
      await fs.writeFile(temporary, JSON.stringify({
        requestId: id, sessionId: state.sessionId, ok: false, finishedUtc: new Date().toISOString(),
        error: 'INTERRUPTED: WARUDO stopped or reloaded the bridge while this request was running. Its effect is unknown; read the state back.',
      }));
      await fs.rename(temporary, output);
    }
    await fs.rm(claimed, { force: true });
  }
}
