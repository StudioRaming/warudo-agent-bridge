#!/usr/bin/env node
// Compiles the runtime against the installed WARUDO's own assemblies, the references
// Playground uses, so errors show up in seconds instead of inside WARUDO.
// Needs WARUDO and any .NET SDK (for Roslyn's csc.dll).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findWarudo } from '../src/warudo-locate.mjs';
import { bundleRuntime, RUNTIME_FILE } from '../src/runtime-bundle.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Takes --warudo DIR or --warudo=DIR, as the CLI does. Anything else stops the check: an argument this script
// ignored used to fall back to the Steam install and report OK for a WARUDO nobody asked to check.
function warudoOption(argv) {
  let value;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--warudo=')) value = argv[i].slice('--warudo='.length);
    else if (argv[i] === '--warudo') value = argv[++i];
    else throw new Error(`Unknown argument ${argv[i]}.`);
    if (!value) throw new Error('--warudo needs the WARUDO install folder.');
  }
  return value;
}

let explicit;
try {
  explicit = warudoOption(process.argv.slice(2));
} catch (error) {
  console.error(`${error.message} Usage: npm run check:runtime -- [--warudo "<WARUDO install folder>"]`);
  process.exit(2);
}
const layout = findWarudo({ explicit });
if (!layout || !fs.existsSync(layout.managed)) {
  const tried = explicit || process.env.WARUDO_PATH;
  console.error(`WARUDO not found${tried ? ` at ${tried}` : ''}. Pass --warudo "<WARUDO install folder>" or set WARUDO_PATH.`);
  process.exit(2);
}

function findCsc() {
  const sdks = execFileSync('dotnet', ['--list-sdks'], { encoding: 'utf8' }).trim().split(/\r?\n/)
    .map((line) => line.match(/^(\S+)\s+\[(.+)\]$/)).filter(Boolean)
    .map(([, version, base]) => path.join(base, version, 'Roslyn', 'bincore', 'csc.dll'))
    .filter((file) => fs.existsSync(file));
  if (!sdks.length) throw new Error('No .NET SDK with Roslyn found (install any .NET SDK).');
  return sdks[sdks.length - 1];
}

// Managed assemblies only. A native DLL has the same "MZ" PE header but no CLI header (data directory 14),
// and csc rejects it with CS0009, failing the whole check.
function isManagedAssembly(file) {
  const header = Buffer.alloc(4096);
  const fd = fs.openSync(file, 'r');
  let size;
  try { size = fs.readSync(fd, header, 0, header.length, 0); } finally { fs.closeSync(fd); }
  if (size < 64 || header.toString('latin1', 0, 2) !== 'MZ') return false;
  const pe = header.readUInt32LE(0x3c);
  if (pe + 24 + 240 > size || header.toString('latin1', pe, pe + 4) !== 'PE\0\0') return false;
  const optional = pe + 24;
  const directories = optional + (header.readUInt16LE(optional) === 0x20b ? 112 : 96);
  return header.readUInt32LE(directories + 14 * 8) !== 0;
}

const references = fs.readdirSync(layout.managed)
  .filter((name) => name.endsWith('.dll'))
  .map((name) => path.join(layout.managed, name))
  .filter(isManagedAssembly);

// The assemblies WARUDO's Playground really references (Warudo.Plugins.Core, PlaygroundManager.InternalAssemblies, 109 names,
// read with ilspy 2026-10-16), plus the base library. The all-DLL compile above accepts types Playground cannot see
// (UnityEngine.Rendering.PostProcessing, Texture.isDataSRGB), so the bundle is compiled a second time with only these.
const PLAYGROUND_ASSEMBLIES = ["ALINE","Animancer","Assembly-CSharp","AudioStream","AudioStreamSupport","Autodesk.Fbx","AVProVideo.Runtime","BezierSolution.Runtime","Cinemachine","CSCore","DOTween","DOTween.Modules","EmbedIO","Heathen.Core","Heathen.Steamworks","Hermes.Protocols","Klak.Spout","Klak.Ndi","Lasp","MagicaCloth","MessagePack","MessagePack.Annotations","MathNet.Numerics","Microsoft.CognitiveServices.Speech","NLayer","netstandard","Newtonsoft.Json","NiloToon.NiloToonURP.Runtime","Popcron.Gizmos","PusherClient","RealisticEyeMovements","Rokoko","RootMotion","RtMidi.Runtime","Swan.Lite","System","System.Core","System.Drawing","System.Linq","System.Xml","System.Net.Http","RuntimeSceneGizmo.Runtime","Steamworks.NET","SteamVR","TransformGizmo","uDesktopDuplication","ULAR","UMod","UMod-Interface","UMod-Shared","uLipSync.Runtime","uOSC.Runtime","uWindowCapture","UniGLTF","UniHumanoid","UniTask","UniTask.DOTween","UniTask.Linq","UnityEngine.JSONSerializeModule","Unity.Collections","Unity.Mathematics","Unity.RenderPipelines.Core.Runtime","Unity.RenderPipelines.Universal.Runtime","Unity.WebP","Unity.WebRTC","UnityEngine.EventSystems","UnityEngine.ImageConversionModule","UnityEngine.InputLegacyModule","UnityEngine.TextRenderingModule","UnityEngine.UnityWebRequestModule","UnityEngine.UnityWebRequestTextureModule","UnityEngine.XRModule","Unity.XR.OpenVR","Unity.XR.Management","UnityGifDecoder","Vexe.Fast.Reflection","VolumetricLightBeam","VRM","VRM10","VRM.QuickMetaLoader","VRMShaders.GLTF.IO.Runtime","Vuplex.WebView","Warudo.Core","Warudo.Plugins.Core","WebsocketSharp","ZibraAILiquid","LeapMotion.LeapCSharp","Ultraleap.Tracking.Core","Ultraleap.Tracking.Hands","MocopiReceiver","System.IO","System.Runtime","Unity.Services.Analytics","Unity.InputSystem","Unity.Timeline","UnityEngine.DirectorModule","UnityEngine.AnimationModule","UnityEngine.CoreModule","YamlDotNet","Lattice.Runtime","AssetTools.NET","FMODUnity","FMODUnityResonance","NativeWebSockets","DeviceId","UnityVicon","UnityEngine.TerrainModule","ViconUnityPlugin","ViconPluginUtils"];
// UnityEngine.UI and UIModule are not in the list, but the pointer code that uses Canvas and EventSystem compiles in WARUDO, so Playground sees them too.
const PLAYGROUND_BASE = ['mscorlib', 'System.Runtime', 'System.Collections', 'System.Numerics', 'UnityEngine.UI', 'UnityEngine.UIModule', 'websocket-sharp', 'UnityEngine.PhysicsModule'];
const playgroundReferences = [...new Set([...PLAYGROUND_BASE, ...PLAYGROUND_ASSEMBLIES])]
  .map((name) => path.join(layout.managed, name + '.dll'))
  .filter((file) => references.includes(file));

const csc = findCsc();

// Not fs.rmSync: on Windows, Node 24.11 ends the process (0xC0000409, no message) when the path holds CJK
// letters, as a TEMP under C:\Users\<Korean or Japanese name> does. unlinkSync handles those paths.
function removeFile(file) {
  try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function compile(label, sources, refs = references) {
  const out = path.join(os.tmpdir(), `warudo-agent-bridge-check-${process.pid}.dll`);
  const rsp = path.join(os.tmpdir(), `warudo-agent-bridge-check-${process.pid}.rsp`);
  fs.writeFileSync(rsp, [
    '/nologo', '/preferreduilang:en-US', '/nostdlib+', '/target:library', '/langversion:9.0', '/warn:4', '/nowarn:1701,1702',
    '/define:UNITY_2021_3_OR_NEWER', `/out:"${out}"`,
    ...refs.map((file) => `/r:"${file}"`),
    ...sources.map((file) => `"${file}"`),
  ].join('\n'));
  const started = Date.now();
  // /noconfig only counts on the command line; inside the response file csc ignores it (warning CS2023).
  const result = spawnSync('dotnet', ['exec', csc, '/noconfig', `@${rsp}`], { encoding: 'utf8' });
  removeFile(rsp);
  removeFile(out);
  const lines = `${result.stdout || ''}${result.stderr || ''}`.split(/\r?\n/).filter((line) => line.trim());
  // A source diagnostic reads "file(1,2): error CS0103: ..."; a command-line one starts the line
  // ("error CS0006: Metadata file ... could not be found", CS0009 for a native image, CS2001 for a missing source).
  const errors = lines.filter((line) => /(^|\s)error [A-Z]+\d+/.test(line));
  const warnings = lines.filter((line) => /(^|\s)warning [A-Z]+\d+/.test(line) && !/CS1701|CS1702|CS8019/.test(line));
  // A failure with no diagnostic in that form still shows what csc printed (or why dotnet could not start it)
  // instead of a bare "0 errors".
  const shown = result.status !== 0 && errors.length === 0 ? (result.error ? [result.error.message] : lines) : [...errors, ...warnings];
  for (const line of shown) console.log(line.replace(root + path.sep, ''));
  console.log(`${result.status === 0 ? 'OK' : 'FAILED'} ${label}: ${sources.length} file(s), ${errors.length} errors, ${warnings.length} warnings, ${Date.now() - started} ms`);
  return result.status === 0;
}

// The split files give readable line numbers; the bundle is what WARUDO actually compiles.
const runtimeDir = path.join(root, 'runtime');
const split = fs.readdirSync(runtimeDir).filter((name) => name.endsWith('.cs')).map((name) => path.join(runtimeDir, name));
let ok = compile('runtime/*.cs', split);
if (ok) {
  const bundlePath = path.join(os.tmpdir(), `${process.pid}-${RUNTIME_FILE}`);
  fs.writeFileSync(bundlePath, bundleRuntime(runtimeDir, 'check'));
  ok = compile(`bundle ${RUNTIME_FILE}`, [bundlePath]);
  if (ok) ok = compile(`bundle ${RUNTIME_FILE} with only the Playground references (${playgroundReferences.length})`, [bundlePath], playgroundReferences);
  removeFile(bundlePath);
}
console.log(`${references.length} references from ${layout.managed}`);
process.exit(ok ? 0 : 1);
