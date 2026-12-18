import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bridgeHome, appDir, backupsDir, configPath, runtimeDir, timestamp } from './paths.mjs';
import { findWarudo } from './warudo-locate.mjs';
import { CLIENT_IDS, detectClients, registerClient, unregisterClient, registrationStatus, manualSnippets } from './clients.mjs';
import { readHeartbeat } from './transport.mjs';
import { bundleRuntime, RUNTIME_FILE } from './runtime-bundle.mjs';
import { VERSION } from './version.mjs';
import { TOOLS } from './tools.mjs';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PLAYGROUND_FOLDER = 'WarudoAgentBridge';
export { RUNTIME_FILE };
// 0.1 installed the runtime under this Playground folder.
const LEGACY_PLAYGROUND_FOLDERS = ['StudioRamingAgentBridge'];
const APP_ENTRIES = ['bin', 'src', 'runtime', 'docs', 'package.json', 'LICENSE', 'README.md', 'config.example.json'];
const LEGACY_HOME_ENTRIES = ['node', 'cli', 'bin', 'docs', 'runtime-source', 'install-receipt.json'];

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

export function mcpEntry(home) {
  return { command: process.execPath, args: [path.join(appDir(home), 'bin', 'warudo-agent-bridge.mjs'), 'mcp'] };
}

// Reads the runtime version from an installed Playground folder (bundle or 0.1 split files).
export function runtimeVersionOf(dir) {
  for (const name of [RUNTIME_FILE, 'AgentBridgePlugin.cs']) {
    try {
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      const version = (text.match(/const string Version = "([^"]+)"/) || [])[1];
      if (version) return version;
    } catch { /* try the next layout */ }
  }
  return null;
}

// Where this install came from. A PC without git (or an npm install without .git) still installs.
export function installSource(root = PACKAGE_ROOT) {
  if (!fs.existsSync(path.join(root, '.git'))) return { kind: 'package', root, commit: null, dirty: false, dirtyFiles: 0 };
  const git = (args) => execFileSync('git', ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  try {
    const commit = git(['rev-parse', 'HEAD']).trim() || null;
    const dirtyFiles = git(['status', '--porcelain']).split('\n').filter((line) => line.trim()).length;
    return { kind: 'git', root, commit, dirty: dirtyFiles > 0, dirtyFiles };
  } catch {
    return { kind: 'git', root, commit: null, dirty: null, dirtyFiles: null };
  }
}

// One sha256 over the sorted relative paths and contents of a folder.
// Returns null when a folder or file cannot be read (for example EPERM or locked by antivirus), so install never
// half-finishes and doctor never compares a partial tree. A missing top-level folder hashes as empty.
export function hashTree(dir, read = fs.readFileSync, readdir = fs.readdirSync) {
  const hash = crypto.createHash('sha256');
  const files = [];
  let unreadable = false;
  const walk = (current, prefix) => {
    let entries = [];
    try {
      entries = readdir(current, { withFileTypes: true });
    } catch (error) {
      if (current === dir && error.code === 'ENOENT') return;
      unreadable = true;
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(current, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile()) files.push({ rel: `${prefix}${entry.name}`, full: path.join(current, entry.name) });
    }
  };
  walk(dir, '');
  if (unreadable) return null;
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const file of files) {
    let content;
    try { content = read(file.full); } catch { return null; }
    hash.update(`${file.rel}\0`).update(content).update('\0');
  }
  return hash.digest('hex');
}

// One hash over the installed app: each APP_ENTRIES item that exists in the app folder, in APP_ENTRIES order.
// installApp copies only APP_ENTRIES and doctor hashes the same installed folder, so a missing entry is skipped on
// both sides. A folder entry is hashed with hashTree, a file entry by its bytes.
// Returns null when any existing entry cannot be read.
export function appHashOf(app, read = fs.readFileSync) {
  const parts = [];
  for (const name of APP_ENTRIES) {
    const full = path.join(app, name);
    if (!fs.existsSync(full)) continue;
    let hash;
    try {
      hash = fs.statSync(full).isDirectory()
        ? hashTree(full, read)
        : crypto.createHash('sha256').update(read(full)).digest('hex');
    } catch {
      return null;
    }
    if (hash === null) return null;
    parts.push(`${name}:${hash}`);
  }
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
}

const fileHash = (file) => {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
};

// Not fs.cpSync or fs.rmSync: on Windows they end the process with no message when the path holds CJK letters
// (Node 22.21 cpSync 0xC0000005, Node 24.11 both 0xC0000409; fine in 24.19), and the home sits in the user's
// profile, whose name is often Korean or Japanese. The calls below handle such paths on every Node we support.
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

const exists = (file) => {
  try { fs.lstatSync(file); return true; } catch { return false; }
};

// movedFrom: where the tree was before a rename, so links that still name that place map into the copy too.
function copyTree(from, to, movedFrom = from, { overwrite = true } = {}) {
  // fs.cpSync refused this too (ERR_FS_CP_EINVAL); copying a folder into itself would never end.
  if (inside(from, to)) throw new Error(`Cannot copy ${from} into itself (${to}).`);
  copyEntry(from, to, { from: [from, movedFrom], to, overwrite });
}

function copyEntry(from, to, roots) {
  const stat = fs.lstatSync(from);
  // Without overwrite, a file or link already there stays and only what is missing is copied.
  if (!roots.overwrite && !stat.isDirectory() && exists(to)) return;
  if (stat.isSymbolicLink()) {
    copyLink(from, to, roots);
  } else if (stat.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) copyEntry(path.join(from, name), path.join(to, name), roots);
  } else {
    fs.copyFileSync(from, to);
  }
}

// A link is copied as a link and never followed, so a broken one copies too. One that points inside the copied
// tree points to the same place in the copy, so a backup still holds together once the original is removed
// (fs.cpSync kept it on the original); any other keeps its target. A link to a folder, or a broken one (on Windows
// most likely a junction), becomes a junction: it needs no admin rights. A file link needs them; without them the
// file's contents are copied instead, so the backup is not lost.
function copyLink(from, to, roots) {
  let target = path.resolve(path.dirname(from), fs.readlinkSync(from));
  // Where the target is now: a link naming the tree's place before a rename no longer resolves through itself.
  let current = target;
  const root = roots.from.find((candidate) => inside(candidate, target));
  if (root) {
    current = path.join(roots.from[0], path.relative(root, target));
    target = path.join(roots.to, path.relative(root, target));
  }
  let isFile = false;
  try { isFile = !fs.statSync(current).isDirectory(); } catch { /* broken link */ }
  if (!isFile) return fs.symlinkSync(target, to, 'junction');
  try {
    fs.symlinkSync(target, to, 'file');
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    fs.copyFileSync(current, to);
  }
}

function removeTree(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) removeTree(path.join(target, name));
    fs.rmdirSync(target);
    return;
  }
  try {
    fs.unlinkSync(target);
  } catch (error) {
    if (stat.isSymbolicLink() && (error.code === 'EPERM' || error.code === 'EISDIR')) fs.rmdirSync(target); // a directory link
    else if (error.code === 'EPERM') { fs.chmodSync(target, 0o666); fs.unlinkSync(target); } // a read-only file
    else throw error;
  }
}

function copyToBackup(target, backupRoot, label, movedFrom = target) {
  if (!fs.existsSync(target)) return null;
  const destination = path.join(backupRoot, label);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  copyTree(target, destination, movedFrom);
  return destination;
}

function moveToBackup(target, backupRoot, label, movedFrom = target) {
  const destination = copyToBackup(target, backupRoot, label, movedFrom);
  if (destination) removeTree(target);
  return destination;
}

// WARUDO watches Playground for *.cs events and recompiles everything once per event.
// A folder rename is not a *.cs event, so folders leave Playground by one rename to a
// staging area on the same volume (outside Playground) and are backed up from there.
const stagingPath = (layout) => path.join(path.dirname(layout.streamingAssets), '.warudo-agent-bridge-staging');

function stagingDir(layout) {
  const dir = stagingPath(layout);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The staging folder sits in WARUDO's own install folder, so it goes once it is empty again (every use moves
// its entry on). One that still holds something, such as a parked folder whose backup failed, stays.
function releaseStaging(layout) {
  try { fs.rmdirSync(stagingPath(layout)); } catch { /* absent, not empty, or in use: leave it */ }
}

function moveOutOfPlayground(folder, layout, backupRoot, label) {
  const parked = path.join(stagingDir(layout), `${path.basename(folder)}-${process.pid}-${Date.now()}`);
  const entry = { folder, backup: null };
  try {
    fs.renameSync(folder, parked);
    entry.parked = parked;
  } catch (error) {
    // A locked file blocks the rename; fall back to per-file removal (costs extra reloads, still correct).
    entry.fallback = error.code;
  }
  const source = entry.parked || folder;
  try {
    entry.backup = copyToBackup(source, backupRoot, label, folder);
    if (entry.backup) removeTree(source);
  } catch (error) {
    // The same lock can stop the copy or the removal halfway, after the folder left Playground or lost some of
    // its files. Hand the entry to the caller so it can put the folder back.
    error.movedEntry = entry;
    throw error;
  }
  return entry;
}

// Installs the runtime as one bundled file. Unchanged: no file event, no reload.
// Changed: old folders leave by rename (no event), the bundle arrives by one rename (one reload).
const countScripts = (dir) => {
  let count = 0;
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(current, entry.name));
      else if (entry.name.endsWith('.cs')) count += 1;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return count;
};

export function installRuntime(layout, { backupRoot, source = PACKAGE_ROOT, warudoRunning = false, force = false } = {}) {
  const bundle = bundleRuntime(path.join(source, 'runtime'), VERSION);
  const target = path.join(layout.playground, PLAYGROUND_FOLDER);
  const targetFile = path.join(target, RUNTIME_FILE);
  const legacy = LEGACY_PLAYGROUND_FOLDERS.map((name) => path.join(layout.playground, name)).filter((folder) => fs.existsSync(path.join(folder, 'AgentBridgePlugin.cs')));
  const previousVersion = runtimeVersionOf(target) || (legacy.length ? runtimeVersionOf(legacy[0]) : null);
  const current = fs.existsSync(target) ? fs.readdirSync(target) : null;
  const unchanged = legacy.length === 0 && current && current.length === 1 && current[0] === RUNTIME_FILE && fs.readFileSync(targetFile, 'utf8') === bundle;

  // WARUDO's watcher reports every *.cs file that appears or disappears and recompiles all of
  // Playground (several seconds) for each. Removing many old files while WARUDO runs would
  // chain that many recompiles, so that case waits for WARUDO to be closed.
  const removedScripts = unchanged ? 0 : legacy.reduce((sum, folder) => sum + countScripts(folder), 0) +
    (current && !(current.length === 1 && current[0] === RUNTIME_FILE) ? countScripts(target) : 0);
  if (warudoRunning && removedScripts > 1 && !force) {
    return { target: targetFile, changed: false, deferred: true, previousVersion, version: previousVersion, removedScripts, backups: [], strays: [] };
  }

  const moved = [];
  if (!unchanged) {
    const staged = path.join(stagingDir(layout), `${RUNTIME_FILE}.${process.pid}.tmp`);
    try {
      for (const folder of legacy) moved.push(moveOutOfPlayground(folder, layout, backupRoot, path.join('playground', path.basename(folder))));
      if (current) moved.push(moveOutOfPlayground(target, layout, backupRoot, path.join('playground', PLAYGROUND_FOLDER)));
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(staged, bundle, 'utf8');
      fs.renameSync(staged, targetFile);
    } catch (error) {
      // The old runtime has already left Playground. A failure here (an antivirus holding the new file, a full
      // disk) used to leave Playground with an empty folder and WARUDO with no bridge at all, so put it back.
      if (error.movedEntry) moved.push(error.movedEntry);
      // A lock that stopped the rename can stop this delete too; that must not skip the restore below.
      let stagedLeft = null;
      try { removeTree(staged); } catch (cleanupError) { stagedLeft = cleanupError; }
      // The new file is renamed in last, so a target file here is the old runtime, not yet moved: a 0.1 folder
      // failed before it. Keep it, and put back whatever already left.
      if (!fs.existsSync(targetFile)) {
        try { fs.rmdirSync(target); } catch { /* not empty or already gone */ }
      }
      let restored = false;
      let complete = true;
      for (const { folder, backup, parked } of moved) {
        try {
          // overwrite: false fills in what a half-finished removal deleted and leaves the files that stayed.
          if (backup) copyTree(backup, folder, backup, { overwrite: false });
          else if (parked && fs.existsSync(parked) && !fs.existsSync(folder)) fs.renameSync(parked, folder);
          else continue;
          restored = true;
        } catch {
          complete = false;
        }
      }
      if (restored && complete) error.message += ' The previous runtime was put back; run install again.';
      else if (!complete) error.message += ` Some of the previous runtime could not be put back; copy it from ${backupRoot} or run install again.`;
      if (stagedLeft) error.message += ` The staged file ${staged} could not be deleted (${stagedLeft.message}); delete it once nothing holds it.`;
      throw error;
    }
  }
  releaseStaging(layout);
  const strays = findStrayCopies(layout.playground, target);
  return { target: targetFile, changed: !unchanged, previousVersion, version: runtimeVersionOf(target), backups: moved.map((m) => m.backup).filter(Boolean), fallbacks: moved.filter((m) => m.fallback).length, strays };
}

// Uninstall leaves Playground by folder rename, which WARUDO does not notice: the bridge stays
// loaded until WARUDO restarts, instead of forcing a recompile of everyone's Playground scripts.
export function removeRuntime(layout, backupRoot) {
  const target = path.join(layout.playground, PLAYGROUND_FOLDER);
  const backup = fs.existsSync(target) ? moveOutOfPlayground(target, layout, backupRoot, path.join('playground', PLAYGROUND_FOLDER)).backup : null;
  releaseStaging(layout);
  return backup;
}

// Another AgentBridgePlugin outside our folder breaks compilation. Report it; never delete user files we do not own.
function findStrayCopies(playground, ours) {
  const strays = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!samePath(full, ours)) walk(full, depth + 1);
      } else if (entry.name.endsWith('.cs')) {
        try {
          if (/partial class AgentBridgePlugin\b/.test(fs.readFileSync(full, 'utf8'))) strays.push(full);
        } catch { /* unreadable */ }
      }
    }
  };
  walk(playground, 0);
  return strays;
}

// True while the WARUDO process that last ran the bridge is alive.
function warudoRunning(home) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(runtimeDir(home), 'state.json'), 'utf8'));
    process.kill(state.pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function installApp(home, backupRoot) {
  const target = appDir(home);
  if (samePath(target, PACKAGE_ROOT)) return { target, copied: false };
  moveToBackup(target, backupRoot, 'app');
  fs.mkdirSync(target, { recursive: true });
  for (const entry of APP_ENTRIES) {
    const from = path.join(PACKAGE_ROOT, entry);
    if (fs.existsSync(from)) copyTree(from, path.join(target, entry));
  }
  return { target, copied: true };
}

// 0.1 kept the server under <home>/node. Keep that path working as a thin forwarder.
function migrateLegacyHome(home, backupRoot) {
  const legacyServer = path.join(home, 'node', 'mcp-server.mjs');
  if (!fs.existsSync(legacyServer) || fs.readFileSync(legacyServer, 'utf8').includes('warudo-agent-bridge legacy shim')) return null;
  const moved = LEGACY_HOME_ENTRIES.map((entry) => moveToBackup(path.join(home, entry), backupRoot, path.join('legacy-0.1', entry))).filter(Boolean);
  fs.mkdirSync(path.join(home, 'node'), { recursive: true });
  fs.writeFileSync(legacyServer, [
    '#!/usr/bin/env node',
    '// warudo-agent-bridge legacy shim: 0.1 MCP configs pointed here.',
    "process.argv.splice(2, 0, 'mcp');",
    "await import('../app/bin/warudo-agent-bridge.mjs');",
    '',
  ].join('\n'));
  return moved;
}

const printable = (text) => /^[\x20-\x7e]*$/.test(text);

// cmd.exe decodes a .cmd file in the console's OEM code page, not UTF-8, so a non-ASCII path written into one
// (a Korean or Japanese user name) reaches node as mojibake. Such a path is written through the environment
// variable it lives under, which cmd expands as Unicode; fallback is used when no variable leaves only ASCII.
export function cmdPath(file, env = process.env, fallback = null) {
  const literal = (text) => text.replace(/%/g, '%%');
  if (printable(file)) return literal(file);
  const roots = ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']
    .map((name) => ({ name, value: String(env[name] || '').replace(/[\\/]+$/, '') }))
    .filter(({ value }) => value && file.toLowerCase().startsWith(`${value.toLowerCase()}\\`) && printable(file.slice(value.length)))
    .sort((a, b) => b.value.length - a.value.length);
  if (roots.length) return `%${roots[0].name}%${literal(file.slice(roots[0].value.length))}`;
  return fallback ?? literal(file);
}

export function writeLaunchers(home, env = process.env) {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const entry = path.join(appDir(home), 'bin', 'warudo-agent-bridge.mjs');
  // The launchers live in <home>\bin, so the entry can always be reached from their own folder (%~dp0). A Node
  // path no variable can carry would be misread for certain, so node from PATH is the better bet.
  const target = `"${cmdPath(process.execPath, env, 'node')}" "${cmdPath(entry, env, `%~dp0${path.relative(bin, entry)}`)}"`;
  fs.writeFileSync(path.join(bin, 'warudo-agent.cmd'), `@echo off\r\n${target} %*\r\n`);
  fs.writeFileSync(path.join(bin, 'warudo-agent-mcp.cmd'), `@echo off\r\n${target} mcp %*\r\n`);
}

function resolveClients(requested, detected) {
  if (!requested || requested === 'auto') return CLIENT_IDS.filter((id) => detected[id]);
  if (requested === 'none') return [];
  const list = requested.split(',').map((value) => value.trim()).filter(Boolean);
  const unknown = list.filter((id) => !CLIENT_IDS.includes(id));
  if (unknown.length) throw new Error(`Unknown client(s): ${unknown.join(', ')}. Use ${CLIENT_IDS.join(', ')}, auto or none.`);
  return list;
}

export function install(options = {}) {
  // Reject invalid client selections before touching installed files or discovering clients.
  resolveClients(options.clients, {});
  const home = bridgeHome(options.home);
  // An app folder inside a folder it copies from would copy into itself; refuse before any file changes.
  const source = !samePath(appDir(home), PACKAGE_ROOT) && APP_ENTRIES.map((entry) => path.join(PACKAGE_ROOT, entry)).find((from) => inside(from, appDir(home)));
  if (source) throw new Error(`The bridge home ${home} is inside ${source}, which install copies from. Choose a home outside it.`);
  const backupRoot = path.join(backupsDir(home), `${timestamp()}-install`);
  fs.mkdirSync(runtimeDir(home), { recursive: true });
  const report = { version: VERSION, home, backups: backupRoot };

  report.legacyMigrated = migrateLegacyHome(home, backupRoot);
  report.source = installSource();
  report.app = installApp(home, backupRoot);
  report.appHash = appHashOf(report.app.target);
  writeLaunchers(home);
  if (!fs.existsSync(configPath(home))) {
    fs.copyFileSync(path.join(PACKAGE_ROOT, 'config.example.json'), configPath(home));
    report.config = 'created';
  } else {
    report.config = 'kept';
  }

  if (!options.skipRuntime) {
    const layout = findWarudo({ explicit: options.warudo });
    if (!layout) {
      report.runtime = { status: 'warudo-not-found', hint: 'Pass --warudo "<WARUDO install folder>" or set WARUDO_PATH.' };
    } else {
      const result = installRuntime(layout, { backupRoot, warudoRunning: warudoRunning(home), force: options.force === true });
      report.runtime = { status: result.deferred ? 'deferred' : result.changed ? 'installed' : 'unchanged', warudo: layout.root, ...result };
    }
  } else {
    report.runtime = { status: 'skipped' };
  }
  // Only a runtime file this install actually wrote or verified gets a hash.
  report.runtimeHash = report.runtime.status === 'installed' || report.runtime.status === 'unchanged' ? fileHash(report.runtime.target) : null;

  const entry = mcpEntry(home);
  const detected = detectClients();
  report.clients = resolveClients(options.clients, detected).map((client) => registerClient(client, entry, { backupDir: path.join(backupRoot, 'client-configs') }));
  report.manual = manualSnippets(entry);
  fs.writeFileSync(path.join(home, 'install-receipt.json'), `${JSON.stringify({ installedUtc: new Date().toISOString(), ...report }, null, 2)}\n`);
  return report;
}

// A folder --purge may empty: one the bridge itself created. A file that only has a marker's name proves nothing
// (another program can keep a runtime/state.json), so each marker must hold what the bridge writes into it and
// name this very home: the install receipt (home, version), the plugin's state.json (protocol, features, home) or
// an installed app/package.json of this package.
function looksLikeBridgeHome(home) {
  const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const namesThisHome = (value) => typeof value === 'string' && value !== '' && samePath(value, home);
  const packageName = (readJson(path.join(PACKAGE_ROOT, 'package.json')) || {}).name;
  const app = readJson(path.join(appDir(home), 'package.json'));
  const receipt = readJson(path.join(home, 'install-receipt.json'));
  const state = readJson(path.join(runtimeDir(home), 'state.json'));
  return (isObject(receipt) && typeof receipt.version === 'string' && namesThisHome(receipt.home)) ||
    (isObject(state) && Number.isInteger(state.protocol) && Array.isArray(state.features) && namesThisHome(state.home)) ||
    Boolean(isObject(app) && packageName && app.name === packageName);
}

export function uninstall(options = {}) {
  // Reject invalid client selections before touching installed files or discovering clients.
  resolveClients(options.clients, {});
  const home = bridgeHome(options.home);
  // --purge deletes what is in the home, so a folder that is not a bridge home (a wrong --home or environment
  // variable) is refused before the runtime or any client entry is removed.
  if (options.purge && fs.existsSync(home) && fs.readdirSync(home).some((entry) => entry !== 'backups') && !looksLikeBridgeHome(home)) {
    throw new Error(`PURGE_REFUSED: ${home} does not look like a WARUDO Agent Bridge home (no install-receipt.json, app/package.json or runtime/state.json that names this folder); nothing was removed.`);
  }
  const backupRoot = path.join(backupsDir(home), `${timestamp()}-uninstall`);
  const report = { home, backups: backupRoot };
  const layout = findWarudo({ explicit: options.warudo });
  report.runtime = layout ? { removed: removeRuntime(layout, backupRoot), note: 'Restart WARUDO to unload the bridge.' } : 'warudo-not-found';
  report.clients = resolveClients(options.clients || 'auto', options.clients === 'none' ? {} : { ...detectClients() }).map((client) => unregisterClient(client, { backupDir: path.join(backupRoot, 'client-configs') }));
  if (options.purge) {
    // Nothing may have created the home (no runtime or client to back up); the report still has to come back.
    for (const entry of fs.existsSync(home) ? fs.readdirSync(home) : []) {
      if (entry !== 'backups') removeTree(path.join(home, entry));
    }
    report.purged = true;
  }
  return report;
}

// A cold Windows start with a Defender scan can pass 5 s, so the default is 10 s.
const SELF_TEST_TIMEOUT_MS = Number(process.env.WARUDO_AGENT_BRIDGE_SELF_TEST_TIMEOUT_MS) || 10000;

// Starts the installed MCP server and asks what a client would ask: a 2026-07-28 tools/list and a
// 2025-06-18 initialize. The child never touches WARUDO for these. Always killed after the timeout (10 s by default).
export function mcpSelfTest(entry, { home, timeoutMs = SELF_TEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const replies = new Map();
    let settled = false;
    let timer = null;
    let child = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) { child.stdin.destroy(); child.kill(); }
      resolve(result);
    };
    const check = () => {
      const list = replies.get(1);
      const init = replies.get(2);
      if (!list || !init) return;
      const tools = list.result && list.result.tools;
      if (list.error || !Array.isArray(tools) || tools.length === 0) return finish({ ok: false, detail: `tools/list returned ${list.error ? `error ${list.error.message}` : 'no tools'} under 2026-07-28` });
      if (!Number.isInteger(list.result.ttlMs) || list.result.ttlMs < 0) return finish({ ok: false, detail: `tools/list under 2026-07-28 lacks a valid ttlMs (${JSON.stringify(list.result.ttlMs)}); Claude Code drops every tool` });
      if (!['public', 'private'].includes(list.result.cacheScope)) return finish({ ok: false, detail: `tools/list under 2026-07-28 lacks a valid cacheScope (${JSON.stringify(list.result.cacheScope)}); Claude Code drops every tool` });
      if (init.error || !init.result || !init.result.protocolVersion) return finish({ ok: false, detail: `initialize 2025-06-18 failed${init.error ? `: ${init.error.message}` : ''}` });
      finish({ ok: true, detail: `${tools.length} tools, ttlMs ${list.result.ttlMs}, cacheScope ${list.result.cacheScope}; initialize 2025-06-18 -> ${init.result.protocolVersion}`, tools: tools.map((tool) => tool.name) });
    };
    try {
      child = spawn(process.execPath, [entry, 'mcp'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: home ? { ...process.env, WARUDO_AGENT_BRIDGE_HOME: home } : process.env });
    } catch (error) {
      finish({ ok: false, detail: `cannot start ${entry}: ${error.message}` });
      return;
    }
    timer = setTimeout(() => finish({ ok: false, detail: `no complete reply within ${timeoutMs} ms` }), timeoutMs);
    child.on('error', (error) => finish({ ok: false, detail: `cannot start ${entry}: ${error.message}` }));
    child.on('close', (code) => finish({ ok: false, detail: `server exited early (code ${code})` }));
    child.stdin.on('error', () => { /* the exit handler reports it */ });
    let buffered = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffered += chunk;
      let newline;
      while ((newline = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (!line) continue;
        try {
          const message = JSON.parse(line);
          if (message && message.id !== undefined) replies.set(message.id, message);
        } catch { /* not a JSON-RPC line */ }
      }
      check();
    });
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    send({ id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } });
    send({ id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'warudo-agent-bridge-doctor', version: VERSION } } });
  });
}

function readReceipt(home) {
  try { return JSON.parse(fs.readFileSync(path.join(home, 'install-receipt.json'), 'utf8')); } catch { return null; }
}

export async function doctor(options = {}) {
  const home = bridgeHome(options.home);
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  const [major] = process.versions.node.split('.').map(Number);
  add('node', major >= 20, `Node ${process.versions.node} (${process.execPath})`);
  add('home', fs.existsSync(home), home);
  const appVersion = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(appDir(home), 'package.json'), 'utf8')).version; } catch { return null; }
  })();
  add('app', appVersion !== null, appVersion ? `${appVersion} at ${appDir(home)}` : 'not installed; run install');
  const receipt = readReceipt(home);
  const source = receipt && receipt.source;
  if (source) add('install source', null, `${source.kind}${source.commit ? ` ${source.commit.slice(0, 7)}` : ''}${source.dirty === true ? `, dirty (${source.dirtyFiles} files)` : source.dirty === false ? ', clean' : ''} from ${source.root}`);
  else add('install source', null, receipt ? 'not recorded (installed before receipts kept a source); run install' : 'no install receipt');
  if (appVersion !== null) {
    const current = receipt && receipt.appHash ? appHashOf(appDir(home)) : null;
    if (receipt && receipt.appHash && current === null) {
      add('app matches receipt', null, 'cannot read every file in the installed app, cannot compare');
    } else if (receipt && receipt.appHash) {
      add('app matches receipt', current === receipt.appHash, current === receipt.appHash ? `installed app hash ${current.slice(0, 12)}` : `installed app changed after install (receipt ${receipt.appHash.slice(0, 12)}, now ${current.slice(0, 12)}); run install`);
    } else {
      add('app matches receipt', null, 'receipt has no appHash, cannot compare; run install to record it');
    }
    const entry = path.join(appDir(home), 'bin', 'warudo-agent-bridge.mjs');
    if (fs.existsSync(entry)) {
      const selfTest = await mcpSelfTest(entry, { home });
      add('mcp self-test', selfTest.ok, selfTest.detail);
      if (selfTest.ok && !samePath(PACKAGE_ROOT, appDir(home))) {
        const ours = TOOLS.map((tool) => tool.name);
        const same = ours.length === selfTest.tools.length && ours.every((name) => selfTest.tools.includes(name));
        if (!same) add('tool list', null, `installed app has ${selfTest.tools.length} tools, this package has ${ours.length}`);
      }
    } else {
      add('mcp self-test', false, `${entry} is missing; run install`);
    }
  }
  try {
    const config = JSON.parse(fs.readFileSync(configPath(home), 'utf8'));
    add('config', true, `${configPath(home)} (componentCall.allow: ${(config.componentCall && config.componentCall.allow || []).length} entries)`);
  } catch (error) {
    add('config', false, `${configPath(home)}: ${error.code === 'ENOENT' ? 'missing' : error.message}`);
  }
  const layout = findWarudo({ explicit: options.warudo });
  add('warudo', Boolean(layout), layout ? layout.root : 'not found (use --warudo)');
  if (layout) {
    const runtimeVersion = runtimeVersionOf(path.join(layout.playground, PLAYGROUND_FOLDER));
    const bundled = fs.existsSync(path.join(layout.playground, PLAYGROUND_FOLDER, RUNTIME_FILE));
    add('playground runtime', runtimeVersion === VERSION && bundled, runtimeVersion ? `${runtimeVersion} in ${path.join(layout.playground, PLAYGROUND_FOLDER)}${runtimeVersion === VERSION ? '' : ` (client is ${VERSION}; run install)`}` : 'missing; run install');
    const strays = findStrayCopies(layout.playground, path.join(layout.playground, PLAYGROUND_FOLDER));
    add('no duplicate runtime', strays.length === 0, strays.length ? `remove: ${strays.join(', ')}` : 'ok');
  }
  try {
    const { state, health } = await readHeartbeat(home);
    add('live bridge', state.version === VERSION, `WARUDO pid ${state.pid}, session ${state.sessionId}, scene ${state.scene ?? '-'}, heartbeat ${health.ageMs} ms, runtime ${state.version}${state.version === VERSION ? '' : ` (restart WARUDO or let Playground reload to load ${VERSION})`}`);
  } catch (error) {
    add('live bridge', false, error.message);
  }
  for (const client of CLIENT_IDS) add(`client ${client}`, null, registrationStatus(client));
  return { ok: checks.every((check) => check.ok !== false), checks };
}
