// J9 and J12 for the Copilot CLI transport: large output arrives whole, and the argument list never carries
// the options Copilot ignores or misreads.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CopilotCliTransport, NO_TOOLS, copilotArgs } from './transport.js';

const script = (body: string): string => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-transport-')), 'fake-copilot.js');
  fs.writeFileSync(file, body);
  return file;
};

test('transport: 300,000 bytes of stdout arrive whole, with multi-byte characters intact', async () => {
  const file = script("process.stdin.resume().on('end',()=>process.stdout.write('é'.repeat(150000)))");
  const out = await new CopilotCliTransport({ command: process.execPath, commandArgs: [file] }).complete('go');
  assert.equal(out, 'é'.repeat(150000));
  assert.equal(Buffer.byteLength(out), 300_000);
});

test('J12 and J16: every text-only call carries --available-tools=none_such_tool, never an empty list, never an allow flag', () => {
  for (const args of [copilotArgs(), copilotArgs('m1')]) {
    assert.ok(args.includes(`--available-tools=${NO_TOOLS}`), args.join(' '));
    assert.equal(NO_TOOLS, 'none_such_tool');
    assert.ok(!args.includes('--available-tools=') && !args.includes('--available-tools'), 'an empty or space-separated list is ignored by the CLI');
    assert.ok(!args.some((a) => a.startsWith('--allow')));
  }
});

test('J16: the comment no longer claims non-interactive mode denies every tool', () => {
  const src = fs.readFileSync(path.join(__dirname, 'transport.ts'), 'utf8');
  assert.ok(!/every tool is denied/i.test(src), 'the false claim is gone');
  assert.match(src, /does NOT deny every tool/);
});

/** A fake `copilot` that stays silent (exit 0, no output) for its first `silent` calls, counted in a file. */
function silentFor(silent: number, failAfter?: number): { file: string; calls: () => number } {
  const counter = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-transport-')), 'calls.txt');
  const body = `const fs=require('fs');let n=0;try{n=Number(fs.readFileSync(${JSON.stringify(counter)},'utf8'))}catch{}
n+=1;fs.writeFileSync(${JSON.stringify(counter)},String(n));
process.stdin.resume().on('end',()=>{ ${failAfter !== undefined ? `if(n>${failAfter}){process.stderr.write('boom');process.exit(2)}` : ''} if(n>${silent})process.stdout.write('the answer'); });`;
  return { file: script(body), calls: () => Number(fs.readFileSync(counter, 'utf8')) };
}

test('J13: a blank answer is asked for again, and the third attempt can succeed', async () => {
  const fake = silentFor(2);
  const out = await new CopilotCliTransport({ command: process.execPath, commandArgs: [fake.file] }).complete('go');
  assert.equal(out, 'the answer');
  assert.equal(fake.calls(), 3);
});

test('J13: three blank answers fail with "returned no assistant output in 3 attempts", and no fourth call is made', async () => {
  const fake = silentFor(3);
  await assert.rejects(new CopilotCliTransport({ command: process.execPath, commandArgs: [fake.file] }).complete('go'), /returned no assistant output in 3 attempts/);
  assert.equal(fake.calls(), 3);
});

test('J13: a real error is not retried', async () => {
  const fake = silentFor(0, 0);
  await assert.rejects(new CopilotCliTransport({ command: process.execPath, commandArgs: [fake.file] }).complete('go'), /exited with code 2: boom/);
  assert.equal(fake.calls(), 1);
});
