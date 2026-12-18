// The MCP server and the WARUDO runtime ship separately. These checks catch the two halves drifting apart.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { TOOLS } from '../src/tools.mjs';
import { VERSION } from '../src/version.mjs';

const runtimeDir = new URL('../runtime/', import.meta.url);
const core = fs.readFileSync(new URL('AgentBridgePlugin.cs', runtimeDir), 'utf8');
const leaseFree = new Set([...core.match(/LeaseFreeOperations = new HashSet<string>\s*\{([\s\S]*?)\};/)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));

test('every tool operation is dispatched by the runtime', () => {
  const cases = new Set([...core.matchAll(/case "([a-z._]+)":/g)].map((m) => m[1]));
  const missing = TOOLS.filter((tool) => !cases.has(tool.operation)).map((tool) => `${tool.name} -> ${tool.operation}`);
  assert.deepEqual(missing, []);
});

test('tools marked as lease-free are exactly the operations the runtime runs without a lease', () => {
  for (const tool of TOOLS) {
    // The runtime frees these only for some arguments (a pick that does not select, a save that
    // does not overwrite); the MCP server takes the lease when the runtime asks for it.
    if (tool.kind === 'lease' || tool.operation === 'viewport.pick' || tool.operation === 'character.pose.save') continue;
    assert.equal(!tool.needsLease, leaseFree.has(tool.operation), `${tool.name} (${tool.kind}) disagrees with LeaseFreeOperations`);
  }
});

// warudo_camera_restore puts back what warudo_camera_get read, and WARUDO's FOV slider (CameraAsset.FieldOfView,
// FloatSlider 0.1..179) allows more than the 10..120 that warudo_camera_zoom sets. Restore used zoom's range, so a
// user's FOV of 8 or 130 could be read but not restored.
test('camera restore accepts every field of view WARUDO\'s camera can hold', () => {
  const schema = TOOLS.find((tool) => tool.operation === 'camera.restore').inputSchema.properties.fieldOfView;
  assert.ok(schema.minimum <= 0.1 && schema.maximum >= 179, `schema allows ${schema.minimum}..${schema.maximum}`);
  const camera = fs.readFileSync(new URL('AgentBridgePlugin.Camera.cs', runtimeDir), 'utf8');
  const restore = camera.slice(camera.indexOf('op == "camera.restore"'), camera.indexOf('Unsupported camera operation'));
  const [, low, high] = restore.match(/fov < ([\d.]+)f? \|\| fov > ([\d.]+)f?\)/);
  assert.deepEqual([Number(low), Number(high)], [schema.minimum, schema.maximum]);
});

test('package, runtime constant and plugin attribute carry the same version', () => {
  assert.equal(core.match(/const string Version = "([^"]+)"/)[1], VERSION);
  assert.equal(core.match(/\[PluginType\([^\]]*Version = "([^"]+)"/)[1], VERSION);
});

test('the restore object the runtime builds is a valid warudo_plugin_patch input', () => {
  const plugins = fs.readFileSync(new URL('AgentBridgePlugin.Plugins.cs', runtimeDir), 'utf8');
  const initializer = plugins.match(/var restore = new JObject \{([^}]*)\}/);
  assert.ok(initializer, 'restore initializer not found');
  const keys = new Set([...initializer[1].matchAll(/\["(\w+)"\]/g)].map((m) => m[1]));
  for (const m of plugins.matchAll(/restore\["(\w+)"\]\s*=/g)) keys.add(m[1]);
  const schema = TOOLS.find((tool) => tool.name === 'warudo_plugin_patch').inputSchema;
  assert.ok(keys.size >= 3, 'expected pluginId, fields and allowUnrestorable');
  for (const key of keys) assert.ok(key in schema.properties, `restore.${key} is not an input of warudo_plugin_patch (additionalProperties is false)`);
});

test('config.example.json shows the defaults the runtime actually uses', () => {
  const example = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(example.componentCall.allow, [], 'no component method is allowed by default');
  // RetentionPolicy field initializers, runtime/AgentBridgePlugin.Config.cs:18-27.
  const config = fs.readFileSync(new URL('AgentBridgePlugin.Config.cs', runtimeDir), 'utf8');
  const body = config.match(/sealed class RetentionPolicy\s*\{([\s\S]*?)\n\s*\}/)[1];
  const defaults = Object.fromEntries([...body.matchAll(/public (?:double|int) (\w+) = ([\d.]+);/g)].map((m) => [m[1][0].toLowerCase() + m[1].slice(1), Number(m[2])]));
  assert.equal(Object.keys(defaults).length, 7, 'all seven retention fields were parsed');
  assert.deepEqual(example.retention, defaults);
});
