import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const WARUDO_DIR = path.join('steamapps', 'common', 'Warudo');

// libraryfolders.vdf lists every Steam library as "path"  "D:\\SteamLibrary".
export function parseLibraryFolders(text) {
  const paths = [];
  for (const match of String(text).matchAll(/"path"\s+"((?:[^"\\]|\\.)*)"/g)) {
    paths.push(match[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"'));
  }
  return paths;
}

const STEAM_KEYS = [['HKCU\\Software\\Valve\\Steam', 'SteamPath'], ['HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'], ['HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath']];

// Registry strings as stored, '' for an absent value. reg.exe prints piped output in the console code page, so a
// Steam folder with Korean or Japanese characters came back garbled and was never found; PowerShell is asked
// for UTF-8 instead. Without PowerShell, reg.exe still gets ASCII paths right.
export function readRegistryStrings(pairs) {
  const reads = pairs.map(([key, value]) => `[string](Get-ItemProperty -LiteralPath 'Registry::${key}' -Name '${value}' -ErrorAction SilentlyContinue).'${value}'`);
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${reads.join('; ')}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 20_000 });
    const lines = output.replace(/^\uFEFF/, '').split(/\r?\n/);
    const values = pairs.map((pair, index) => (lines[index] || '').trim());
    // All empty can also mean PowerShell ran but could not read (a locked-down policy): let reg.exe try.
    if (values.some(Boolean)) return values;
  } catch { /* no PowerShell */ }
  return pairs.map(([key, value]) => {
    try {
      const match = execFileSync('reg', ['query', key, '/v', value], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).match(/REG_SZ\s+(.+)\s*$/m);
      return match ? match[1].trim() : '';
    } catch {
      return ''; // key absent
    }
  });
}

function registrySteamPaths() {
  if (process.platform !== 'win32') return [];
  return readRegistryStrings(STEAM_KEYS).filter(Boolean).map((value) => path.normalize(value));
}

export function steamLibraries({ steamRoots } = {}) {
  const roots = steamRoots || [...registrySteamPaths(), 'C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam'];
  const libraries = new Set();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    libraries.add(path.normalize(root));
    try {
      const vdf = fs.readFileSync(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8');
      for (const library of parseLibraryFolders(vdf)) libraries.add(path.normalize(library));
    } catch { /* no library file */ }
  }
  return [...libraries];
}

// Accepts the WARUDO install folder, Warudo_Data, StreamingAssets or Playground.
export function warudoLayout(candidate) {
  if (!candidate) return null;
  let dir = path.resolve(candidate);
  const base = path.basename(dir).toLowerCase();
  if (base === 'playground') dir = path.dirname(dir);
  if (path.basename(dir).toLowerCase() === 'streamingassets') dir = path.dirname(dir);
  if (path.basename(dir).toLowerCase() === 'warudo_data') dir = path.dirname(dir);
  const data = path.join(dir, 'Warudo_Data');
  const streamingAssets = path.join(data, 'StreamingAssets');
  if (!fs.existsSync(streamingAssets)) return null;
  return {
    root: dir,
    streamingAssets,
    playground: path.join(streamingAssets, 'Playground'),
    managed: path.join(data, 'Managed'),
    executable: path.join(dir, 'Warudo.exe'),
  };
}

export function findWarudo({ explicit, steamRoots } = {}) {
  const direct = explicit || process.env.WARUDO_PATH;
  if (direct) return warudoLayout(direct);
  // Steam leaves the folder behind on uninstall when it still holds user files, and WARUDO keeps characters
  // and scenes in StreamingAssets. A library that has Warudo.exe wins over an earlier leftover folder.
  let leftover = null;
  for (const library of steamLibraries({ steamRoots })) {
    const layout = warudoLayout(path.join(library, WARUDO_DIR));
    if (!layout) continue;
    if (fs.existsSync(layout.executable)) return layout;
    leftover = leftover || layout;
  }
  return leftover;
}
