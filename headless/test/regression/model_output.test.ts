// Model output at the process boundary: what the Copilot CLI transport does with output that is empty, huge, not valid UTF-8,
// split in the middle of a character, or never arrives. A tiny node script stands in for the `copilot` executable and counts
// how often it was started.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { CopilotCliTransport } from '../../src/transport';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-reg-copilot-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const SCRIPT = path.join(dir, 'fake-copilot.mjs');
fs.writeFileSync(
  SCRIPT,
  `
import * as fs from 'node:fs';
const counter = process.env.REG_COUNTER;
const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) + 1 : 1;
fs.writeFileSync(counter, String(n));
const mode = process.env.REG_MODE;
process.stdin.resume();
process.stdin.on('data', () => {});
await new Promise((r) => process.stdin.on('end', r));
const out = (b) => new Promise((r) => process.stdout.write(b, r));
if (mode === 'blank') { process.exit(0); }
if (mode === 'blank-twice') { if (n <= 2) process.exit(0); await out('answer'); process.exit(0); }
if (mode === 'fail') { process.stderr.write('boom: not signed in'); process.exit(3); }
if (mode === 'hang') { setInterval(() => {}, 1000); await new Promise(() => {}); }
if (mode === 'invalid-utf8') { await out(Buffer.concat([Buffer.from('{"ok":true,"note":"'), Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from('"}\\n')])); process.exit(0); }
if (mode === 'split-char') {
  const bytes = Buffer.from('start \\u{1F680} \\u4E2D end');
  for (let i = 0; i < bytes.length; i++) { await out(bytes.subarray(i, i + 1)); await new Promise((r) => setTimeout(r, 2)); }
  process.exit(0);
}
if (mode === 'big') { const line = 'x'.repeat(1023) + '\\n'; for (let i = 0; i < 2048; i++) await out(line); await out('{"final":true}'); process.exit(0); }
if (mode === 'crlf') { await out('\\ufeff\\r\\nline one\\r\\nline two\\r\\n\\r\\n'); process.exit(0); }
if (mode === 'stderr-noise') { process.stderr.write('warning: something\\n'.repeat(5000)); await out('fine'); process.exit(0); }
process.exit(9);
`,
);

let seq = 0;
async function ask(mode: string, extra: { timeoutMs?: number } = {}): Promise<{ text?: string; error?: Error; spawns: number }> {
  const counter = path.join(dir, `count-${++seq}`);
  const transport = new CopilotCliTransport({ command: process.execPath, commandArgs: [SCRIPT], env: { ...process.env, REG_MODE: mode, REG_COUNTER: counter }, ...extra });
  let text: string | undefined;
  let error: Error | undefined;
  try {
    text = await transport.complete('prompt');
  } catch (e) {
    error = e as Error;
  }
  return { text, error, spawns: fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0 };
}

test('J13: blank output three times fails with the counted message, after exactly 3 starts', async () => {
  const r = await ask('blank');
  assert.match(String(r.error?.message), /returned no assistant output in 3 attempts/);
  assert.equal(r.spawns, 3);
});

test('J13: blank twice then an answer is an answer', async () => {
  const r = await ask('blank-twice');
  assert.equal(r.text, 'answer');
  assert.equal(r.spawns, 3);
});

test('a real error (non-zero exit) is never retried and keeps the CLI\'s own words', async () => {
  const r = await ask('fail');
  assert.match(String(r.error?.message), /exited with code 3: boom: not signed in/);
  assert.equal(r.spawns, 1);
});

test('non-UTF-8 bytes become replacement characters; the answer around them is still delivered', async () => {
  const r = await ask('invalid-utf8');
  assert.equal(r.error, undefined);
  assert.match(r.text!, /^\{"ok":true,"note":"�+"\}$/);
  assert.doesNotThrow(() => JSON.parse(r.text!));
});

test('a character split across chunks arrives whole', async () => {
  const r = await ask('split-char');
  assert.equal(r.text, 'start \u{1F680} 中 end');
});

test('J9: 2 MB of output arrives whole (no buffer cap, nothing read only after exit)', async () => {
  const r = await ask('big');
  assert.equal(r.error, undefined);
  assert.ok(r.text!.length > 2_000_000, `${r.text!.length} characters`);
  assert.ok(r.text!.endsWith('{"final":true}'));
});

test('a BOM and CRLF around the answer are trimmed, and the lines inside keep their text', async () => {
  const r = await ask('crlf');
  assert.equal(r.text, 'line one\r\nline two');
});

test('a noisy stderr (5,000 warning lines) does not stop or change the answer', async () => {
  const r = await ask('stderr-noise');
  assert.equal(r.text, 'fine');
});

test('a CLI that never answers is stopped at the limit, with the limit in the message, and not asked again', async () => {
  const r = await ask('hang', { timeoutMs: 600 });
  assert.match(String(r.error?.message), /did not answer within 1s/);
  assert.equal(r.spawns, 1);
});

test('a command that does not exist is "not installed", not a crash', async () => {
  const transport = new CopilotCliTransport({ command: path.join(dir, 'no-such-copilot-binary') });
  await assert.rejects(transport.complete('p'), /not installed or not on PATH/);
});
