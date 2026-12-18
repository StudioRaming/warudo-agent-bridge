import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { parseLibraryFolders, findWarudo, warudoLayout, readRegistryStrings } from '../src/warudo-locate.mjs';
import { bridgeHome } from '../src/paths.mjs';
import { upsertCodexServer, removeCodexServer, upsertJsonServer, removeJsonServer, registerClient, unregisterClient, writeAtomic } from '../src/clients.mjs';
import { install, installSource, appHashOf, hashTree, installRuntime, removeRuntime, PACKAGE_ROOT, PLAYGROUND_FOLDER, RUNTIME_FILE, runtimeVersionOf } from '../src/install.mjs';
import { VERSION } from '../src/version.mjs';
import { removeTemp } from './helpers/temp.mjs';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wab-install-'));

function fakeWarudo(base) {
  const root = path.join(base, 'steamapps', 'common', 'Warudo');
  fs.mkdirSync(path.join(root, 'Warudo_Data', 'StreamingAssets', 'Playground'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Warudo_Data', 'Managed'), { recursive: true });
  return root;
}

test('Steam library folders are parsed, including escaped Windows paths', () => {
  const vdf = '"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"\n\t}\n\t"1"\n\t{\n\t\t"path"\t\t"D:\\\\SteamLibrary"\n\t\t"apps" { "2079120" "1" }\n\t}\n}';
  assert.deepEqual(parseLibraryFolders(vdf), ['C:\\Program Files (x86)\\Steam', 'D:\\SteamLibrary']);
});

// Read-only: the long date format is set on every Windows install and holds local script on localized ones
// (Korean "yyyy'년' M'월' d'일' dddd"), which reg.exe's piped output turned into U+FFFD when read as UTF-8.
test('registry strings come back as stored, one per requested value', { skip: process.platform !== 'win32' && 'Windows registry' }, () => {
  const [missing, longDate] = readRegistryStrings([['HKCU\\Software\\StudioRaming\\NoSuchKeyForTests', 'Nope'], ['HKCU\\Control Panel\\International', 'sLongDate']]);
  assert.equal(missing, '');
  assert.ok(longDate.length > 0 && !longDate.includes('\uFFFD'), `garbled: ${JSON.stringify(longDate)}`);
});

// Stubbed, so these hold on any locale: what PowerShell prints is parsed line by line, and reg.exe is the
// fallback only when PowerShell gives nothing at all.
function stubRegistry(t, outputs) {
  const calls = [];
  t.mock.method(childProcess, 'execFileSync', (command, args) => {
    calls.push(command);
    const output = outputs[command];
    if (output instanceof Error) throw output;
    return typeof output === 'function' ? output(args) : output;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return calls;
}
const pairs = [['HKCU\\Software\\Valve\\Steam', 'SteamPath'], ['HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath']];

test('PowerShell registry output is read as UTF-8 text, one line per value, BOM removed', (t) => {
  const calls = stubRegistry(t, { 'powershell.exe': '\uFEFFD:\\게임\\Steam\r\n\r\n' });
  assert.deepEqual(readRegistryStrings(pairs), ['D:\\게임\\Steam', '']);
  assert.deepEqual(calls, ['powershell.exe'], 'one value found: reg.exe is not asked');
});

test('reg.exe answers when PowerShell is missing or reads nothing', (t) => {
  const reg = (args) => (args[1] === pairs[1][0] ? `\r\n${pairs[1][0]}\r\n    InstallPath    REG_SZ    C:\\Steam\r\n\r\n` : (() => { throw new Error('absent'); })());
  const calls = stubRegistry(t, { 'powershell.exe': '\r\n\r\n', reg });
  assert.deepEqual(readRegistryStrings(pairs), ['', 'C:\\Steam']);
  assert.deepEqual(calls, ['powershell.exe', 'reg', 'reg']);
  t.mock.restoreAll();
  stubRegistry(t, { 'powershell.exe': Object.assign(new Error('spawn powershell.exe ENOENT'), { code: 'ENOENT' }), reg });
  assert.deepEqual(readRegistryStrings(pairs), ['', 'C:\\Steam']);
});

test('a blank WARUDO_AGENT_BRIDGE_HOME means the default home, as the runtime reads it', () => {
  const saved = process.env.WARUDO_AGENT_BRIDGE_HOME;
  try {
    process.env.WARUDO_AGENT_BRIDGE_HOME = '  ';
    assert.equal(bridgeHome(), path.join(os.homedir(), '.warudo-agent-bridge'));
  } finally {
    if (saved === undefined) delete process.env.WARUDO_AGENT_BRIDGE_HOME;
    else process.env.WARUDO_AGENT_BRIDGE_HOME = saved;
  }
});

test('WARUDO is found in a secondary Steam library and from any of its folders', () => {
  // WARUDO_PATH wins over the Steam search (the installer tells users to set it), so a developer
  // machine with it set would test the real install instead of the fake library.
  const savedWarudoPath = process.env.WARUDO_PATH;
  delete process.env.WARUDO_PATH;
  const base = temp();
  try {
    const steam = path.join(base, 'Steam');
    const library = path.join(base, 'Library');
    fs.mkdirSync(path.join(steam, 'steamapps'), { recursive: true });
    fs.writeFileSync(path.join(steam, 'steamapps', 'libraryfolders.vdf'), `"libraryfolders" { "1" { "path" "${library.replace(/\\/g, '\\\\')}" } }`);
    const root = fakeWarudo(library);
    assert.equal(findWarudo({ steamRoots: [steam] }).root, root);
    const playground = path.join(root, 'Warudo_Data', 'StreamingAssets', 'Playground');
    assert.equal(warudoLayout(playground).root, root);
    assert.equal(warudoLayout(path.dirname(playground)).root, root);
    assert.equal(warudoLayout(path.join(base, 'nothing')), null);
  } finally {
    if (savedWarudoPath !== undefined) process.env.WARUDO_PATH = savedWarudoPath;
    removeTemp(base);
  }
});

test('Codex registration replaces both 0.1 spellings and leaves other settings byte-identical', () => {
  const before = [
    'model = "gpt-5"',
    '',
    '[mcp_servers.warudo_agent_bridge]',
    "command = 'node'",
    "args = ['old.mjs']",
    '',
    '[mcp_servers.other]',
    'command = "x"',
    '',
    '[mcp_servers.warudo-agent-bridge]',
    "command = 'node'",
    '',
    '[mcp_servers.warudo-agent-bridge.env]',
    'A = "1"',
    '',
    '[features]',
    'x = true',
    '',
  ].join('\r\n');
  const entry = { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\Users\\me\\.warudo-agent-bridge\\app\\bin\\warudo-agent-bridge.mjs', 'mcp'] };
  const { text, replaced } = upsertCodexServer(before, entry);
  assert.equal(replaced, true);
  assert.equal((text.match(/\[mcp_servers\.warudo[-_]agent[-_]bridge\]/g) || []).length, 1, 'one main table');
  assert.equal((text.match(/\[mcp_servers\.warudo[-_]agent[-_]bridge\.env\]/g) || []).length, 1, 'the user env sub-table is kept once');
  // Every byte outside the bridge tables stays: the blank line after each removed table belongs to what follows it.
  // The user's env sub-table moves along to follow the new main table.
  assert.equal(text, [
    'model = "gpt-5"',
    '',
    '',
    '[mcp_servers.other]',
    'command = "x"',
    '',
    '',
    '[features]',
    'x = true',
    '',
    '[mcp_servers.warudo-agent-bridge]',
    "command = 'C:\\Program Files\\nodejs\\node.exe'",
    "args = ['C:\\Users\\me\\.warudo-agent-bridge\\app\\bin\\warudo-agent-bridge.mjs', 'mcp']",
    'startup_timeout_sec = 20',
    'tool_timeout_sec = 180',
    'enabled = true',
    '',
    '[mcp_servers.warudo-agent-bridge.env]',
    'A = "1"',
    '',
  ].join('\r\n'), 'Windows paths use TOML literal strings');
  assert.equal(upsertCodexServer(text, entry).text, text, 'registration is idempotent');
  assert.equal(removeCodexServer(text).removed, 2, 'uninstall removes the main table and its env sub-table');
});

test('re-registering in Codex keeps the comment that introduces the next server', () => {
  const before = [
    '[mcp_servers.warudo-agent-bridge]',
    '# a note inside the bridge table',
    "command = 'node'",
    '',
    '',
    '# Blender MCP: added by hand',
    '[mcp_servers.blender]',
    'command = "python"',
    '',
  ].join('\n');
  const { text } = removeCodexServer(before);
  assert.equal(text, ['', '', '# Blender MCP: added by hand', '[mcp_servers.blender]', 'command = "python"', ''].join('\n'));
  assert.ok(upsertCodexServer(before, { command: 'node', args: ['a.mjs', 'mcp'] }).text.includes('# Blender MCP: added by hand\n[mcp_servers.blender]'));
});

test('a bridge table header quoted inside another server\'s multi-line string is left alone', () => {
  const other = [
    '[mcp_servers.notes]',
    'command = "notes"',
    'prompt = """',
    '[mcp_servers.warudo-agent-bridge]',
    'command = "not a real table"',
    '"""',
    "extra = '''",
    '[mcp_servers.warudo-agent-bridge]',
    "'''",
  ];
  const before = [...other, '', '[mcp_servers.warudo-agent-bridge]', "command = 'node'", ''].join('\n');
  const { text, removed } = removeCodexServer(before);
  assert.equal(removed, 1);
  assert.equal(text, [...other, '', ''].join('\n'));
});

test('JSON client configs keep other servers', () => {
  const before = JSON.stringify({ globalShortcut: 'x', mcpServers: { other: { command: 'y' } } });
  const { text } = upsertJsonServer(before, { command: 'node', args: ['a'] });
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed.mcpServers.other, { command: 'y' });
  assert.deepEqual(parsed.mcpServers['warudo-agent-bridge'], { command: 'node', args: ['a'] });
  assert.equal(parsed.globalShortcut, 'x');
  assert.equal(JSON.parse(removeJsonServer(text).text).mcpServers['warudo-agent-bridge'], undefined);
  assert.throws(() => upsertJsonServer('[1]', { command: 'n', args: [] }), /config root is not an object/);
});

test('runtime install moves a 0.1 copy to backups and reports foreign copies without deleting them', () => {
  const base = temp();
  const layout = warudoLayout(fakeWarudo(base));
  const legacy = path.join(layout.playground, 'StudioRamingAgentBridge');
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'AgentBridgePlugin.cs'), 'const string Version = "0.1.0"; public sealed partial class AgentBridgePlugin {}');
  const foreign = path.join(layout.playground, 'MyStuff');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'Copy.cs'), 'public sealed partial class AgentBridgePlugin {}');
  fs.writeFileSync(path.join(layout.playground, 'Unrelated.cs'), 'class Unrelated {}');
  const backupRoot = path.join(base, 'backups');

  const result = installRuntime(layout, { backupRoot });
  assert.equal(result.changed, true);
  assert.equal(result.previousVersion, '0.1.0');
  assert.equal(result.version, VERSION);
  assert.equal(fs.existsSync(legacy), false);
  assert.ok(fs.existsSync(path.join(backupRoot, 'playground', 'StudioRamingAgentBridge', 'AgentBridgePlugin.cs')));
  assert.deepEqual(result.strays, [path.join(foreign, 'Copy.cs')]);
  assert.ok(fs.existsSync(path.join(layout.playground, 'Unrelated.cs')));
  // One bundled file: WARUDO recompiles once per *.cs event, so one file means one reload.
  assert.deepEqual(fs.readdirSync(path.join(layout.playground, PLAYGROUND_FOLDER)), [RUNTIME_FILE]);
  assert.equal(runtimeVersionOf(path.join(layout.playground, PLAYGROUND_FOLDER)), VERSION);
  // Nothing is parked inside Playground; staging lives beside StreamingAssets.
  assert.deepEqual(fs.readdirSync(layout.playground).sort(), ['MyStuff', PLAYGROUND_FOLDER, 'Unrelated.cs'].sort());
  removeTemp(base);
});

test('a failed runtime swap puts the previous runtime back instead of leaving Playground empty', () => {
  const base = temp();
  const layout = warudoLayout(fakeWarudo(base));
  const folder = path.join(layout.playground, PLAYGROUND_FOLDER);
  fs.mkdirSync(folder, { recursive: true });
  const old = 'public sealed partial class AgentBridgePlugin { const string Version = "0.1.9"; }\n';
  fs.writeFileSync(path.join(folder, RUNTIME_FILE), old);
  // An antivirus scanner still holds the freshly written bundle when it is moved into Playground.
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith(RUNTIME_FILE)) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' });
    return rename(from, to);
  };
  try {
    assert.throws(() => installRuntime(layout, { backupRoot: path.join(base, 'backup') }), /EPERM.*previous runtime was put back/);
  } finally {
    fs.renameSync = rename;
  }
  assert.deepEqual(fs.readdirSync(folder), [RUNTIME_FILE]);
  assert.equal(fs.readFileSync(path.join(folder, RUNTIME_FILE), 'utf8'), old);
  const staging = path.join(path.dirname(layout.streamingAssets), '.warudo-agent-bridge-staging');
  assert.deepEqual(fs.readdirSync(staging).filter((name) => name.endsWith('.tmp')), []);
  // Once the file is free again, install goes through.
  assert.equal(installRuntime(layout, { backupRoot: path.join(base, 'backup2') }).version, VERSION);
  removeTemp(base);
});

test('the previous runtime is put back even when the staged bundle cannot be deleted either', () => {
  const base = temp();
  const layout = warudoLayout(fakeWarudo(base));
  const folder = path.join(layout.playground, PLAYGROUND_FOLDER);
  fs.mkdirSync(folder, { recursive: true });
  const old = 'public sealed partial class AgentBridgePlugin { const string Version = "0.1.9"; }\n';
  fs.writeFileSync(path.join(folder, RUNTIME_FILE), old);
  // One scanner lock holds the new bundle: renaming it into Playground fails, and so does deleting it.
  const { renameSync, unlinkSync } = fs;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith(RUNTIME_FILE) && String(from).endsWith('.tmp')) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' });
    return renameSync(from, to);
  };
  fs.unlinkSync = (file) => {
    if (String(file).endsWith('.tmp')) throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${file}'`), { code: 'EBUSY' });
    return unlinkSync(file);
  };
  try {
    assert.throws(() => installRuntime(layout, { backupRoot: path.join(base, 'backup') }), /EPERM.*previous runtime was put back.*could not be deleted/s);
  } finally {
    fs.renameSync = renameSync;
    fs.unlinkSync = unlinkSync;
  }
  assert.equal(fs.readFileSync(path.join(folder, RUNTIME_FILE), 'utf8'), old);
  removeTemp(base);
});

// The lock that stops the swap can also stop the removal of the old folder halfway: a terminal whose current
// folder is the runtime folder blocks the rename and the final rmdir, and a scanner can hold a parked file.
test('an old runtime folder that is only half removed is put back too', () => {
  for (const where of ['in Playground', 'after it was parked', 'while backing up the parked folder']) {
    const base = temp();
    const layout = warudoLayout(fakeWarudo(base));
    const folder = path.join(layout.playground, PLAYGROUND_FOLDER);
    fs.mkdirSync(folder, { recursive: true });
    const old = 'public sealed partial class AgentBridgePlugin { const string Version = "0.1.9"; }\n';
    fs.writeFileSync(path.join(folder, RUNTIME_FILE), old);
    const parkedPrefix = `${PLAYGROUND_FOLDER}-${process.pid}-`;
    const { renameSync, rmdirSync, copyFileSync } = fs;
    const parkedPath = (target) => path.basename(String(target)).startsWith(parkedPrefix);
    fs.renameSync = (from, to) => {
      if (where === 'in Playground' && from === folder) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return renameSync(from, to);
    };
    // The removal deletes the files first and the folder last, so a locked folder is left empty: half removed.
    fs.rmdirSync = (target, ...rest) => {
      const halfway = where === 'in Playground' ? target === folder : where === 'after it was parked' && parkedPath(target);
      if (halfway) throw Object.assign(new Error(`EPERM: operation not permitted, rmdir '${target}'`), { code: 'EPERM' });
      return rmdirSync(target, ...rest);
    };
    fs.copyFileSync = (from, to, ...rest) => {
      if (where === 'while backing up the parked folder' && parkedPath(path.dirname(String(from)))) throw Object.assign(new Error('EBUSY: resource busy or locked, copyfile'), { code: 'EBUSY' });
      return copyFileSync(from, to, ...rest);
    };
    try {
      assert.throws(() => installRuntime(layout, { backupRoot: path.join(base, 'backup') }), /previous runtime was put back/, where);
    } finally {
      fs.renameSync = renameSync;
      fs.rmdirSync = rmdirSync;
      fs.copyFileSync = copyFileSync;
    }
    assert.equal(fs.readFileSync(path.join(folder, RUNTIME_FILE), 'utf8'), old, where);
    removeTemp(base);
  }
});

// The 0.1 folder is moved before the current one, so when it fails the current runtime file is still in place.
test('a 0.1 folder that is only half removed is put back while the current runtime stays', () => {
  const base = temp();
  const layout = warudoLayout(fakeWarudo(base));
  const legacy = path.join(layout.playground, 'StudioRamingAgentBridge');
  fs.mkdirSync(legacy);
  const legacyFiles = { 'AgentBridgePlugin.cs': 'const string Version = "0.1.0"; public sealed partial class AgentBridgePlugin {}', 'Scene.cs': 'partial class AgentBridgePlugin {}' };
  for (const [name, text] of Object.entries(legacyFiles)) fs.writeFileSync(path.join(legacy, name), text);
  const folder = path.join(layout.playground, PLAYGROUND_FOLDER);
  fs.mkdirSync(folder);
  const current = 'public sealed partial class AgentBridgePlugin { const string Version = "0.1.9"; }\n';
  fs.writeFileSync(path.join(folder, RUNTIME_FILE), current);
  const { renameSync, unlinkSync } = fs;
  fs.renameSync = (from, to) => {
    if (from === legacy) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return renameSync(from, to);
  };
  // AgentBridgePlugin.cs goes first; Scene.cs is held, so the folder is left half removed.
  const held = path.join(legacy, 'Scene.cs');
  fs.unlinkSync = (target) => {
    if (target === held) throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${held}'`), { code: 'EPERM' });
    return unlinkSync(target);
  };
  try {
    assert.throws(() => installRuntime(layout, { backupRoot: path.join(base, 'backup') }), /previous runtime was put back/);
  } finally {
    fs.renameSync = renameSync;
    fs.unlinkSync = unlinkSync;
  }
  for (const [name, text] of Object.entries(legacyFiles)) assert.equal(fs.readFileSync(path.join(legacy, name), 'utf8'), text, name);
  assert.deepEqual(fs.readdirSync(folder), [RUNTIME_FILE]);
  assert.equal(fs.readFileSync(path.join(folder, RUNTIME_FILE), 'utf8'), current);
  removeTemp(base);
});

test('reinstalling an unchanged runtime touches no file in Playground', () => {
  const base = temp();
  const layout = warudoLayout(fakeWarudo(base));
  installRuntime(layout, { backupRoot: path.join(base, 'b1') });
  const file = path.join(layout.playground, PLAYGROUND_FOLDER, RUNTIME_FILE);
  const before = fs.statSync(file).mtimeMs;
  const again = installRuntime(layout, { backupRoot: path.join(base, 'b2') });
  assert.equal(again.changed, false);
  assert.equal(fs.statSync(file).mtimeMs, before);
  assert.equal(fs.existsSync(path.join(base, 'b2')), false, 'no backup when nothing changed');
  removeTemp(base);
});

test('a re-install keeps the settings the user added to our JSON entry and the servers around it', () => {
  const before = JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'o' }, 'warudo-agent-bridge': { command: 'old', args: ['old'], env: { WARUDO_AGENT_BRIDGE_HOME: 'D:\\bridge' }, disabled: false } } });
  const { text, replaced } = upsertJsonServer(before, { command: 'node', args: ['bridge.mjs'] });
  assert.equal(replaced, true);
  assert.deepEqual(JSON.parse(text), {
    theme: 'dark',
    mcpServers: { other: { command: 'o' }, 'warudo-agent-bridge': { command: 'node', args: ['bridge.mjs'], env: { WARUDO_AGENT_BRIDGE_HOME: 'D:\\bridge' }, disabled: false } },
  });
});

test('a JSON config with a BOM is read; one with comments or trailing commas is reported and left alone', () => {
  const dir = temp();
  const saved = process.env.APPDATA;
  process.env.APPDATA = dir;
  try {
    const file = path.join(dir, 'Claude', 'claude_desktop_config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const entry = { command: 'node', args: ['bridge.mjs'] };
    const backupDir = path.join(dir, 'bk');

    fs.writeFileSync(file, '\uFEFF{"theme":"dark","mcpServers":{}}\r\n');
    assert.equal(registerClient('claude-desktop', entry, { backupDir }).status, 'registered');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).theme, 'dark');
    assert.equal(unregisterClient('claude-desktop', { backupDir }).status, 'removed');

    for (const text of ['{\n  // note\n  "mcpServers": {}\n}\n', '{"mcpServers":{},}\n']) {
      fs.writeFileSync(file, text);
      const result = registerClient('claude-desktop', entry, { backupDir });
      assert.equal(result.status, 'failed');
      assert.match(result.detail, /not plain JSON \(comments and trailing commas are not supported\)/);
      assert.equal(fs.readFileSync(file, 'utf8'), text);
      assert.equal(unregisterClient('claude-desktop', { backupDir }).status, 'failed');
    }
  } finally {
    if (saved === undefined) delete process.env.APPDATA; else process.env.APPDATA = saved;
    removeTemp(dir);
  }
});

test('a failed config write leaves no temp file behind', () => {
  const dir = temp();
  try {
    // A non-empty directory in the way makes the final rename fail on every platform.
    const target = path.join(dir, 'config.json');
    fs.mkdirSync(path.join(target, 'inside'), { recursive: true });
    assert.throws(() => writeAtomic(target, '{}'));
    assert.deepEqual(fs.readdirSync(dir), ['config.json']);
  } finally {
    removeTemp(dir);
  }
});

test('a symlinked config is written through the link, which stays a link', (t) => {
  const dir = temp();
  try {
    const real = path.join(dir, 'real', 'mcp.json');
    const link = path.join(dir, 'cfg', 'mcp.json');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.writeFileSync(real, '{}');
    try {
      fs.symlinkSync(real, link, 'file');
    } catch (error) {
      t.skip('cannot create symlinks here: ' + error.code);
      return;
    }
    writeAtomic(link, '{"a":1}');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(real, 'utf8'), '{"a":1}');
  } finally {
    removeTemp(dir);
  }
});

test('install and uninstall leave no staging folder in the WARUDO install folder', async () => {
  const base = temp();
  const layout = warudoLayout(fakeWarudo(base));
  const staging = path.join(path.dirname(layout.streamingAssets), '.warudo-agent-bridge-staging');
  installRuntime(layout, { backupRoot: path.join(base, 'b1') });
  assert.equal(fs.existsSync(staging), false, 'after install');
  fs.mkdirSync(staging); // the empty folder 0.2.0 and earlier left behind
  assert.ok(removeRuntime(layout, path.join(base, 'b2')));
  assert.equal(fs.existsSync(staging), false, 'after uninstall');
  await fs.promises.rm(base, { recursive: true, force: true });
});

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();

test('installSource reports the commit and whether the git tree is dirty', () => {
  const repo = temp();
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  const clean = installSource(repo);
  assert.deepEqual(clean, { kind: 'git', root: repo, commit: git(repo, 'rev-parse', 'HEAD'), dirty: false, dirtyFiles: 0 });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'new');
  const dirty = installSource(repo);
  assert.equal(dirty.dirty, true);
  assert.equal(dirty.dirtyFiles, 2);
  assert.equal(dirty.commit, clean.commit);
  removeTemp(repo);
});

test('a folder without .git is a package source with no commit', () => {
  const dir = temp();
  assert.deepEqual(installSource(dir), { kind: 'package', root: dir, commit: null, dirty: false, dirtyFiles: 0 });
  removeTemp(dir);
});

test('the install receipt records the source and hashes of what was installed', () => {
  const home = temp();
  const report = install({ home, skipRuntime: true, clients: 'none' });
  const receipt = JSON.parse(fs.readFileSync(path.join(home, 'install-receipt.json'), 'utf8'));
  assert.equal(receipt.source.root, PACKAGE_ROOT);
  assert.equal(receipt.source.commit, git(PACKAGE_ROOT, 'rev-parse', 'HEAD'));
  assert.equal(typeof receipt.source.dirty, 'boolean');
  assert.equal(receipt.appHash, appHashOf(path.join(home, 'app')));
  assert.equal(receipt.appHash, report.appHash);
  assert.match(receipt.appHash, /^[0-9a-f]{64}$/);
  assert.equal(receipt.runtimeHash, null, 'runtime was skipped');
  // The hash follows the installed files: one byte changed in app/src changes it.
  const before = hashTree(path.join(home, 'app', 'src'));
  fs.appendFileSync(path.join(home, 'app', 'src', 'version.mjs'), '// hand edit');
  assert.notEqual(hashTree(path.join(home, 'app', 'src')), before);
  assert.notEqual(appHashOf(path.join(home, 'app')), receipt.appHash);
  removeTemp(home);
});

test('an unreadable file under app/src gives a null hash instead of throwing', () => {
  const app = temp();
  for (const name of ['src', 'bin']) fs.mkdirSync(path.join(app, name));
  fs.writeFileSync(path.join(app, 'src', 'a.mjs'), 'a');
  fs.writeFileSync(path.join(app, 'bin', 'b.mjs'), 'b');
  assert.match(appHashOf(app), /^[0-9a-f]{64}$/);
  const locked = (file) => { if (file.endsWith('a.mjs')) throw Object.assign(new Error('locked'), { code: 'EBUSY' }); return fs.readFileSync(file); };
  assert.equal(hashTree(path.join(app, 'src'), locked), null);
  assert.equal(appHashOf(app, locked), null);
  removeTemp(app);
});

test('the app hash changes when package.json or a runtime file changes', () => {
  const app = temp();
  fs.mkdirSync(path.join(app, 'runtime'));
  fs.writeFileSync(path.join(app, 'package.json'), '{"version":"1"}');
  fs.writeFileSync(path.join(app, 'runtime', 'AgentBridgePlugin.cs'), 'old');
  const before = appHashOf(app);
  fs.writeFileSync(path.join(app, 'package.json'), '{"version":"2"}');
  assert.notEqual(appHashOf(app), before);
  fs.writeFileSync(path.join(app, 'package.json'), '{"version":"1"}');
  assert.equal(appHashOf(app), before);
  fs.writeFileSync(path.join(app, 'runtime', 'AgentBridgePlugin.cs'), 'new');
  assert.notEqual(appHashOf(app), before);
  removeTemp(app);
});

test('a folder that cannot be listed gives a null hash, and a missing top-level folder still hashes', () => {
  const app = temp();
  fs.mkdirSync(path.join(app, 'src', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(app, 'src', 'sub', 'a.mjs'), 'a');
  const denied = (dir, options) => {
    if (path.basename(dir) === 'sub') throw Object.assign(new Error('denied'), { code: 'EPERM' });
    return fs.readdirSync(dir, options);
  };
  assert.equal(hashTree(path.join(app, 'src'), undefined, denied), null);
  assert.match(hashTree(path.join(app, 'missing')), /^[0-9a-f]{64}$/);
  removeTemp(app);
});
