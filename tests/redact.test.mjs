import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTemp } from './helpers/temp.mjs';

const core = fs.readFileSync(new URL('../runtime/AgentBridgePlugin.cs', import.meta.url), 'utf8');

// Compiles the runtime's own Redact (and the regexes it uses) with .NET through PowerShell, so the test runs
// the exact source WARUDO compiles, with the same regex engine, without WARUDO.
function redact(messages) {
  const fields = core.match(/static readonly Regex \w+ = new Regex\(@"(?:[^"]|"")*", RegexOptions\.Compiled\);/g) || [];
  const method = core.match(/static string Redact\(string message\)\s*\{[\s\S]*?\n {8}\}/);
  assert.ok(fields.length > 0 && method, 'Redact and its regexes were not found in runtime/AgentBridgePlugin.cs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wab-redact-'));
  try {
    const source = path.join(dir, 'Redact.cs');
    const input = path.join(dir, 'input.json');
    fs.writeFileSync(source, `using System.Text.RegularExpressions;\npublic static class BridgeRedact {\n${fields.join('\n')}\n${method[0]}\npublic static string Run(string m) { return Redact(m); }\n}\n`);
    fs.writeFileSync(input, JSON.stringify(messages));
    const script = [
      `Add-Type -Path '${source.replace(/'/g, "''")}'`,
      `$inputs = Get-Content -Raw -Encoding UTF8 '${input.replace(/'/g, "''")}' | ConvertFrom-Json`,
      "$out = @($inputs | ForEach-Object { [BridgeRedact]::Run($_) })",
      "[Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject $out))",
    ].join('; ');
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8' });
    return JSON.parse(output.trim().split(/\r?\n/).pop());
  } finally {
    removeTemp(dir);
  }
}

test('runtime logs redact secrets in header, query and JSON forms, and leave other text alone', { skip: process.platform !== 'win32' && 'needs Windows PowerShell to compile the C# source' }, () => {
  const cases = [
    // Before the fix the key rule ran first and replaced only the word Bearer, so the token stayed.
    ['Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig', ['eyJhbGciOiJIUzI1NiJ9']],
    ['Cookie: sid=SID1; auth=SECRET2', ['SID1', 'SECRET2']],
    ['GET https://example.test/cb?access_token=TOKEN3&state=1', ['TOKEN3']],
    ['{"token": "TOKEN4", "name": "Miku"}', ['TOKEN4']],
    ['client_secret=SECRET5 password: PASS6', ['SECRET5', 'PASS6']],
    ['refresh accessToken=TOKEN7 apiKey: KEY8', ['TOKEN7', 'KEY8']],
    // Before the fix a quoted value ended at the escaped quote, so the rest of the password stayed.
    ['{"password":"prefix\\"LEAKED9"}', ['LEAKED9']],
    ["password='it\\'s PASS10'", ['PASS10']],
    // JSON inside a JSON string: the key closes with \" and the value is \"...\" (left whole before the fix).
    ['{"body":"{\\"password\\":\\"HUNTER12 PART13\\"}"}', ['HUNTER12', 'PART13']],
    // A quote inside that password is \\\" there, and the value went on to the first \", leaving the rest.
    ['{"body":"{\\"password\\":\\"HUNTER14\\\\\\"PART15\\"}"}', ['HUNTER14', 'PART15']],
    // A password ending in a backslash: \\\\ then the closing \", so the next field stays.
    ['{"body":"{\\"password\\":\\"PASS16\\\\\\\\\\",\\"name\\":\\"Miku\\"}"}', ['PASS16']],
    // Cookie and Authorization inside logged JSON: the key closes with \" like the secret keys above, so the header
    // rule did not match and Basic credentials and cookies reached runtime.logs.
    ['{"body":"{\\"Cookie\\":\\"sid=FAKE17; auth=FAKE18\\",\\"name\\":\\"Miku\\"}"}', ['FAKE17', 'FAKE18']],
    ['{"body":"{\\"Authorization\\":\\"Basic FAKE19\\",\\"name\\":\\"Miku\\"}"}', ['FAKE19']],
    ['{"headers":{"Cookie":"sid=FAKE20"}}', ['FAKE20']],
    ['{"secret": "SECRET11\\\\", "name": "Miku"}', ['SECRET11']],
  ];
  const plain = ['Loaded character Miku in 2.3 s', 'tokenizer ready'];
  const out = redact([...cases.map(([message]) => message), ...plain]);
  cases.forEach(([message, secrets], index) => {
    for (const secret of secrets) assert.ok(!out[index].includes(secret), `${secret} leaked: ${message} -> ${out[index]}`);
    assert.match(out[index], /REDACTED/);
  });
  assert.deepEqual(out.slice(cases.length), plain, 'text without a secret is unchanged');
  assert.ok(out[cases.length - 1].endsWith(', "name": "Miku"}'), `an escaped backslash ends the value at its quote: ${out[cases.length - 1]}`);
  for (const marker of ['FAKE17', 'FAKE19']) {
    const header = cases.findIndex(([message]) => message.includes(marker));
    assert.ok(out[header].endsWith(',\\"name\\":\\"Miku\\"}"}'), `an escaped header value ends at its quote: ${out[header]}`);
  }
  const nested = cases.findIndex(([message]) => message.includes('PASS16'));
  assert.ok(out[nested].endsWith(',\\"name\\":\\"Miku\\"}"}'), `an escaped backslash ends a nested value at its quote: ${out[nested]}`);
});

// Redact runs on every log line a plugin writes, so it must stay linear and look at a bounded part of a long one.
test('runtime log redaction is bounded for a very long line', { skip: process.platform !== 'win32' && 'needs Windows PowerShell to compile the C# source' }, () => {
  const hostile = ['Cookie: ' + 'a=1; '.repeat(40000), '{"x":"' + '\\\\\\"'.repeat(30000) + 'password FAKE21', 'authorization' + '\\"'.repeat(40000) + ':FAKE22'];
  const started = Date.now();
  const out = redact(hostile);
  assert.ok(Date.now() - started < 30000, 'redaction of long lines took too long');
  for (const line of out) assert.ok(line.length <= 20000, 'redaction scans a bounded part of the line: ' + line.length);
  assert.ok(!out.join('').includes('FAKE2'));
});
