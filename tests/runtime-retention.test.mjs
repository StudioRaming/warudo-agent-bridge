import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const maintenance = fs.readFileSync(new URL('../runtime/AgentBridgePlugin.Maintenance.cs', import.meta.url), 'utf8');

// config.json accepts any positive number, and WARUDO's Newtonsoft reads Infinity too. A user who keeps snapshots
// "forever" with snapshotsDays 99999999 made TimeSpan.FromDays throw OverflowException inside Clean, which stopped
// every later step: snapshots, pose previews, .tmp leftovers and the command log rotation never ran again.
test('cleanup never builds a TimeSpan from a retention value', () => {
  const fromConfig = [...maintenance.matchAll(/TimeSpan\.From\w+\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)]
    .map((match) => match[1].trim())
    .filter((argument) => !/^\d+(\.\d+)?$/.test(argument));
  assert.deepEqual(fromConfig, [], 'compare ages with OlderThanHours, not TimeSpan.FromHours/FromDays(policy value)');
  assert.match(maintenance, /static bool OlderThanHours\(DateTime now, DateTime written, double hours\)\s*\{\s*return \(now - written\)\.TotalHours > hours;/);
});
