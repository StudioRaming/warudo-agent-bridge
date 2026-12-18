import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SERVER_NAME = 'warudo-agent-bridge';
export const CLIENT_IDS = ['claude-code', 'codex', 'claude-desktop', 'cursor'];

const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const claudeDesktopConfig = () => path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
const cursorConfig = () => path.join(os.homedir(), '.cursor', 'mcp.json');

function backupFile(file, backupDir) {
  if (!fs.existsSync(file)) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const target = path.join(backupDir, `${path.basename(path.dirname(file))}-${path.basename(file)}`);
  fs.copyFileSync(file, target);
  return target;
}

// A symlinked config (a dotfile repo) is updated through the link: renaming onto the link itself would replace it.
// A failed write or rename leaves no temp file next to the user's config.
export function writeAtomic(file, text) {
  let target = file;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) target = fs.realpathSync(file);
  } catch { /* no file yet, or a dangling link: write at the path itself */ }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, text, 'utf8');
    fs.renameSync(temp, target);
  } catch (error) {
    // unlinkSync, not fs.rmSync: on Windows, Node 24.11's rmSync ends the process for a path with CJK letters,
    // and client configs sit under the user's profile, whose name is often Korean or Japanese.
    try { fs.unlinkSync(temp); } catch { /* never written, or already gone */ }
    throw error;
  }
}

// ---- Codex (config.toml) ----------------------------------------------------

const tomlString = (value) => (/['\r\n]/.test(value) ? JSON.stringify(value) : `'${value}'`);

function codexSectionOwner(line) {
  const match = line.match(/^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))/);
  return match ? (match[1] ?? match[2] ?? match[3]) : null;
}

// Tracks TOML multi-line strings ("""...""" and '''...''') across lines: a line inside one is
// string content, never a table header, even when it starts with "[".
function multiLineState(line, open) {
  let state = open;
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (state !== null) {
      if (state === '"""' && ch === '\\') { i += 1; continue; }
      if (line.startsWith(state, i)) {
        // TOML permits one or two quote characters immediately before the closing triple.
        while (line[i + 1] === ch) i += 1;
        state = null;
      }
      continue;
    }
    if (quote !== null) {
      if (quote === '"' && ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '#') break;
    if (ch !== '"' && ch !== "'") continue;
    if (line.slice(i, i + 3) === ch.repeat(3)) {
      state = ch.repeat(3);
      i += 2;
    } else quote = ch;
  }
  return state;
}

const SERVER_NAMES = [SERVER_NAME, SERVER_NAME.replaceAll('-', '_')];
const MANAGED_CODEX_KEYS = new Set(['command', 'args', 'cwd', 'startup_timeout_sec', 'tool_timeout_sec', 'enabled']);
const isSubTableHeader = (line) => /^\s*\[\s*mcp_servers\s*\.\s*(?:"[^"]+"|'[^']+'|[A-Za-z0-9_-]+)\s*\./.test(line);
const KEY_PART = String.raw`(?:"[^"]*"|'[^']*'|[A-Za-z0-9_-]+)`;
const KEY_LINE = new RegExp(String.raw`^\s*(${KEY_PART}(?:\s*\.\s*${KEY_PART})*)\s*=`);
// The key path of a `key = value` line (a dotted key such as env.TOKEN gives ['env', 'TOKEN']), or null.
const codexKey = (line) => {
  const match = line.match(KEY_LINE);
  return match ? match[1].match(new RegExp(KEY_PART, 'g')).map((part) => part.replace(/^(["'])(.*)\1$/, '$2')) : null;
};
// One entry per key path, the first in the file winning: keys kept from both the current and the 0.1
// table must not define a key twice, which makes Codex reject the file.
const uniqueKeyLines = (entries) => {
  const seen = new Set();
  return entries.filter((entry) => !seen.has(entry.path) && seen.add(entry.path)).flatMap((entry) => entry.lines);
};

const HEADER_LINE = new RegExp(String.raw`^\s*\[\s*(${KEY_PART}(?:\s*\.\s*${KEY_PART})*)\s*\]\s*(?:#.*)?$`);
const UNMERGEABLE_CODEX_MESSAGE = `config.toml has tables for ${SERVER_NAME} that the installer cannot merge safely (the same table or key spelled two ways in the current and the 0.1 entry). Merge them into one [mcp_servers.${SERVER_NAME}] table by hand, then run the command again. Nothing was written.`;
// The identity of a sub-table header, whichever way it is quoted: [mcp_servers."a-b".env], [mcp_servers.'a-b'.env]
// and [mcp_servers.a-b.env] are one table, and so are the current and the 0.1 (underscore) server name.
// Null for a header the key pattern cannot read.
const tableId = (line) => {
  const match = line.match(HEADER_LINE);
  if (!match) return null;
  const parts = match[1].match(new RegExp(KEY_PART, 'g')).map((part) => part.replace(/^(["'])(.*)\1$/, '$2'));
  return JSON.stringify(parts.map((part, index) => (index === 1 && SERVER_NAMES.includes(part) ? SERVER_NAME : part)));
};

const INLINE_CODEX_MESSAGE = `config.toml defines ${SERVER_NAME} as an inline table or dotted key, which the installer cannot edit safely. Convert it to a [mcp_servers.${SERVER_NAME}] table or remove it, then run the command again. Nothing was written.`;

// True when the bridge is spelled as an inline table or a dotted key (mcp_servers = { name = {...} },
// name = {...} under [mcp_servers], mcp_servers.name.command = ...). Appending a [mcp_servers.name] table
// next to one of those would define the server twice, which makes Codex reject the whole file.
function hasInlineCodexServer(text) {
  const name = SERVER_NAMES.map((value) => value.replace(/[-_]/g, '[-_]')).join('|');
  const token = `(?:"(?:${name})"|'(?:${name})'|(?:${name}))`;
  const rootDotted = new RegExp(`^\\s*mcp_servers\\s*\\.\\s*${token}\\s*[.=]`);
  const rootInline = new RegExp(`^\\s*mcp_servers\\s*=.*(?:^|[{,\\s])${token}\\s*[.=]`);
  const inTable = new RegExp(`^\\s*${token}\\s*[.=]`);
  let multi = null;
  let place = 'root'; // root, servers (a plain [mcp_servers] table) or other
  for (const line of text.split(/\r?\n/)) {
    const inString = multi !== null;
    multi = multiLineState(line, multi);
    if (inString) continue;
    if (/^\s*\[/.test(line)) {
      place = /^\s*\[\s*mcp_servers\s*\]\s*(#.*)?$/.test(line) ? 'servers' : 'other';
    } else if (place === 'root' ? rootDotted.test(line) || rootInline.test(line) : place === 'servers' && inTable.test(line)) {
      return true;
    }
  }
  return false;
}

// Removes every [mcp_servers.<name>] table (and its sub-tables) for the bridge,
// including the 0.1 underscore spelling. Other bytes are left untouched: comments and
// blank lines after the bridge's last key belong to whatever follows, so they stay.
// `preserved` holds what the user added to the bridge's tables: key lines the installer does not
// manage, and whole sub-tables such as [mcp_servers.warudo-agent-bridge.env].
export function removeCodexServer(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const names = new Set(SERVER_NAMES);
  const kept = [];
  const preserved = { keys: [], tables: [] };
  let skipping = false;
  let pending = [];
  let removed = 0;
  let multi = null;
  let target = null; // the bridge table being read: its key entries and the keys the installer manages
  let keepKey = false;
  for (const line of lines) {
    const inString = multi !== null;
    multi = multiLineState(line, multi);
    if (!inString && /^\s*\[/.test(line)) {
      const owner = codexSectionOwner(line);
      const ours = owner !== null && names.has(owner);
      if (skipping && !ours) kept.push(...pending);
      pending = [];
      skipping = ours;
      target = null;
      keepKey = false;
      if (ours) {
        removed += 1;
        if (isSubTableHeader(line)) {
          // The same sub-table in the current and the 0.1 table is collected once, its keys merged.
          const header = line.replace(/warudo_agent_bridge/, SERVER_NAME);
          const id = tableId(line);
          if (id === null) throw new Error(UNMERGEABLE_CODEX_MESSAGE);
          let table = preserved.tables.find((entry) => entry.id === id);
          if (!table) preserved.tables.push(table = { header, id, keys: [], owners: new Set() });
          table.owners.add(owner);
          target = { entries: table.keys, managed: null, owner };
        } else {
          target = { entries: preserved.keys, managed: MANAGED_CODEX_KEYS, owner };
        }
      }
    } else if (skipping) {
      if (!inString && /^\s*(#.*)?$/.test(line)) pending.push(line);
      else {
        // A key line takes the comments above it; a line that continues a value (a multi-line array or
        // string) goes with the key before it.
        const key = inString ? null : codexKey(line);
        if (key !== null) {
          keepKey = !(target.managed && target.managed.has(key[0]));
          if (keepKey) target.entries.push({ path: JSON.stringify(key), lines: [...pending, line], owner: target.owner });
        } else if (keepKey) {
          target.entries[target.entries.length - 1].lines.push(...pending, line);
        } else if (!target.managed) {
          // A sub-table line the key pattern does not read (an escaped quote in a key) is kept as it is.
          target.entries.push({ path: Symbol('unread'), lines: [...pending, line] });
          keepKey = true;
        }
        pending = [];
      }
      continue;
    }
    if (!skipping) kept.push(line);
  }
  if (skipping) kept.push(...pending);
  return { text: kept.join(eol), removed, preserved };
}

export function upsertCodexServer(text, { command, args, cwd }) {
  if (hasInlineCodexServer(text)) {
    throw new Error(INLINE_CODEX_MESSAGE);
  }
  const { text: base, removed, preserved } = removeCodexServer(text);
  // A key kept from one table (env = { ... } or env.TOKEN = ...) and a sub-table kept from the other
  // (the same [..env]) would define env twice, which Codex rejects. The user merges those by hand. A file
  // that already clashes inside one table is not made worse and not refused here.
  for (const table of preserved.tables) {
    const sub = JSON.parse(table.id)[2];
    const clash = preserved.keys.some((entry) => typeof entry.path === 'string' && JSON.parse(entry.path)[0] === sub && !table.owners.has(entry.owner));
    if (clash) throw new Error(UNMERGEABLE_CODEX_MESSAGE);
  }
  const eol = base.includes('\r\n') ? '\r\n' : '\n';
  const block = [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${tomlString(command)}`,
    `args = [${args.map(tomlString).join(', ')}]`,
    ...(cwd ? [`cwd = ${tomlString(cwd)}`] : []),
    'startup_timeout_sec = 20',
    // Codex cuts tool calls at 60 s by default; opening a scene or waiting for a load can take longer.
    'tool_timeout_sec = 180',
    'enabled = true',
    ...uniqueKeyLines(preserved.keys),
    ...preserved.tables.flatMap((table) => ['', table.header, ...uniqueKeyLines(table.keys)]),
  ].join(eol);
  const trimmed = base.replace(/(\r?\n)+$/, '');
  return { text: `${trimmed}${trimmed ? eol + eol : ''}${block}${eol}`, replaced: removed > 0 };
}

// ---- JSON configs (Claude Desktop, Cursor) --------------------------------

// Editors on Windows save a BOM that JSON.parse rejects. Comments and trailing commas (JSONC) are not read:
// the file is rewritten as plain JSON, so one that cannot be parsed is reported and left alone.
function parseJsonConfig(text) {
  try {
    return JSON.parse(text.replace(/^﻿/, ''));
  } catch (error) {
    throw new Error(`The config file is not plain JSON (comments and trailing commas are not supported): fix it, then run the command again. Nothing was written. (${error.message})`);
  }
}

export function upsertJsonServer(text, entry) {
  const config = text && text.replace(/^﻿/, '').trim() ? parseJsonConfig(text) : {};
  if (typeof config !== 'object' || Array.isArray(config)) throw new Error('config root is not an object');
  const servers = config.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers : {};
  const replaced = Object.prototype.hasOwnProperty.call(servers, SERVER_NAME);
  // Settings the user added to our entry (env, disabled, ...) stay; only command and args are ours.
  const current = servers[SERVER_NAME];
  const kept = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  config.mcpServers = { ...servers, [SERVER_NAME]: { ...kept, ...entry } };
  return { text: `${JSON.stringify(config, null, 2)}\n`, replaced };
}

export function removeJsonServer(text) {
  if (!text || !text.replace(/^﻿/, '').trim()) return { text, removed: false };
  const config = parseJsonConfig(text);
  if (!config.mcpServers || !Object.prototype.hasOwnProperty.call(config.mcpServers, SERVER_NAME)) return { text, removed: false };
  delete config.mcpServers[SERVER_NAME];
  return { text: `${JSON.stringify(config, null, 2)}\n`, removed: true };
}

// ---- Claude Code (CLI) -------------------------------------------------------

function runClaude(args) {
  let result = spawnSync('claude', args, { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  if (result.error && result.error.code === 'ENOENT' && process.platform === 'win32') {
    // npm installs claude as a .cmd shim, which needs a shell.
    const quoted = ['claude', ...args].map((part) => (/[\s"&|<>^]/.test(part) ? `"${part.replace(/"/g, '""')}"` : part)).join(' ');
    result = spawnSync(quoted, { encoding: 'utf8', windowsHide: true, timeout: 60_000, shell: true });
  }
  return result;
}

const claudeAvailable = () => {
  const result = runClaude(['--version']);
  return !result.error && result.status === 0;
};

// ---- Public API ------------------------------------------------------------

export function detectClients() {
  return {
    'claude-code': claudeAvailable(),
    codex: fs.existsSync(codexHome()),
    'claude-desktop': fs.existsSync(path.dirname(claudeDesktopConfig())),
    cursor: fs.existsSync(path.dirname(cursorConfig())),
  };
}

export function manualSnippets(entry) {
  const quote = (value) => (/\s/.test(value) ? `"${value}"` : value);
  return {
    'claude-code': `claude mcp add -s user ${SERVER_NAME} -- ${[entry.command, ...entry.args].map(quote).join(' ')}`,
    codex: upsertCodexServer('', entry).text.trim(),
    json: JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: entry.command, args: entry.args } } }, null, 2),
  };
}

export function registerClient(client, entry, { backupDir }) {
  try {
    if (client === 'claude-code') {
      if (!claudeAvailable()) return { client, status: 'manual', detail: 'claude CLI not found on PATH', command: manualSnippets(entry)['claude-code'] };
      const current = runClaude(['mcp', 'get', SERVER_NAME]);
      const existed = current.status === 0;
      // claude mcp add refuses an existing name, so the old entry is removed first. Keep what it was (the other
      // clients get a file backup), so a failed add below does not lose it without a trace.
      // mcp get also finds project or local scope entries, which remove -s user leaves alone.
      let previous;
      let removed = false;
      if (existed) {
        fs.mkdirSync(backupDir, { recursive: true });
        previous = path.join(backupDir, 'claude-code-mcp-get.txt');
        fs.writeFileSync(previous, current.stdout || '');
        removed = runClaude(['mcp', 'remove', SERVER_NAME, '-s', 'user']).status === 0;
      }
      const added = runClaude(['mcp', 'add', '-s', 'user', SERVER_NAME, '--', entry.command, ...entry.args]);
      if (added.status !== 0) {
        return {
          client, status: 'failed', detail: (added.stderr || added.stdout || String(added.error || '')).trim(),
          command: manualSnippets(entry)['claude-code'],
          ...(removed ? { note: `The previous user-scope registration was removed (it is recorded in ${previous}); run the command to register again.` } : {}),
        };
      }
      // claude mcp add gets only the command, so settings the user added to the old entry (env, headers) are
      // not carried over; say so and point at the record instead of dropping them silently.
      return {
        client, status: existed ? 'updated' : 'registered', detail: 'user scope',
        ...(removed ? { note: `Only the command was registered again; add back any environment variables or headers the previous entry had (recorded in ${previous}).` } : {}),
      };
    }
    if (client === 'codex') {
      const file = path.join(codexHome(), 'config.toml');
      const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const { text, replaced } = upsertCodexServer(before, entry);
      if (text === before) return { client, status: 'unchanged', file };
      const backup = backupFile(file, backupDir);
      writeAtomic(file, text);
      return { client, status: replaced ? 'updated' : 'registered', file, backup };
    }
    const file = client === 'claude-desktop' ? claudeDesktopConfig() : client === 'cursor' ? cursorConfig() : null;
    if (!file) return { client, status: 'failed', detail: `unknown client ${client}` };
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const { text, replaced } = upsertJsonServer(before, { command: entry.command, args: entry.args });
    if (text === before) return { client, status: 'unchanged', file };
    const backup = backupFile(file, backupDir);
    writeAtomic(file, text);
    return { client, status: replaced ? 'updated' : 'registered', file, backup, ...(client === 'claude-desktop' ? { note: 'Restart Claude Desktop to load it.' } : {}) };
  } catch (error) {
    return { client, status: 'failed', detail: error.message };
  }
}

export function unregisterClient(client, { backupDir }) {
  try {
    if (client === 'claude-code') {
      if (!claudeAvailable()) return { client, status: 'manual', command: `claude mcp remove ${SERVER_NAME} -s user` };
      const removed = runClaude(['mcp', 'remove', SERVER_NAME, '-s', 'user']);
      return { client, status: removed.status === 0 ? 'removed' : 'absent' };
    }
    const file = client === 'codex' ? path.join(codexHome(), 'config.toml') : client === 'claude-desktop' ? claudeDesktopConfig() : cursorConfig();
    if (!fs.existsSync(file)) return { client, status: 'absent' };
    const before = fs.readFileSync(file, 'utf8');
    const result = client === 'codex' ? removeCodexServer(before) : removeJsonServer(before);
    const removed = client === 'codex' ? result.removed > 0 : result.removed;
    if (!removed) return client === 'codex' && hasInlineCodexServer(before) ? { client, status: 'failed', detail: INLINE_CODEX_MESSAGE } : { client, status: 'absent' };
    const backup = backupFile(file, backupDir);
    writeAtomic(file, result.text);
    return { client, status: 'removed', file, backup };
  } catch (error) {
    return { client, status: 'failed', detail: error.message };
  }
}

export function registrationStatus(client) {
  try {
    if (client === 'claude-code') {
      if (!claudeAvailable()) return 'cli-missing';
      const result = runClaude(['mcp', 'get', SERVER_NAME]);
      return result.status === 0 ? `registered: ${(result.stdout.match(/Args: (.*)/) || [])[1] || ''}`.trim() : 'not registered';
    }
    const file = client === 'codex' ? path.join(codexHome(), 'config.toml') : client === 'claude-desktop' ? claudeDesktopConfig() : cursorConfig();
    if (!fs.existsSync(file)) return 'no config';
    const text = fs.readFileSync(file, 'utf8');
    if (client === 'codex') return removeCodexServer(text).removed > 0 ? 'registered' : 'not registered';
    const config = parseJsonConfig(text);
    return config.mcpServers && config.mcpServers[SERVER_NAME] ? 'registered' : 'not registered';
  } catch (error) {
    return `error: ${error.message}`;
  }
}

