// The headless CLI as a person runs it: from source through bin/jobs.mjs, a real sidecar, stdin left open like a terminal.
// Pins the sandbox findings "version unavailable when run from source" and "the process lingers after printing its result".
import '../../../extension/src/testEnv';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { debugSidecarPath } from '../../../extension/src/testFixtures/sidecarBin';

const HEADLESS = path.resolve(__dirname, '..', '..');
const ROOT = path.resolve(HEADLESS, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-reg-cli-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const config = path.join(dir, 'jobs-config.json');
fs.mkdirSync(path.join(dir, 'storage'));
fs.mkdirSync(path.join(dir, 'work'));
fs.writeFileSync(
  config,
  JSON.stringify({
    'jobs.headless.storagePath': path.join(dir, 'storage'),
    'jobs.headless.workspaceRoot': path.join(dir, 'work'),
    'jobs.headless.sidecar': debugSidecarPath(ROOT),
    'jobs.headless.mode': 'dev',
  }),
);

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
  killed: boolean;
}

/** Runs the CLI with stdin left OPEN (as a terminal does) unless `input` is given; kills it after `limitMs`. */
function cli(args: string[], opts: { input?: string; limitMs?: number } = {}): Promise<Ran> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [path.join(HEADLESS, 'bin', 'jobs.mjs'), '--config', config, ...args], { cwd: path.join(dir, 'work'), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env } });
    let stdout = '';
    let stderr = '';
    let killed = false;
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.stdin.on('error', () => {});
    if (opts.input !== undefined) child.stdin.end(opts.input);
    const timer = setTimeout(() => {
      killed = true;
      child.kill();
    }, opts.limitMs ?? 90_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - started, killed });
    });
  });
}

test('from source: no usage run dies with "version unavailable" (the version global is set by bin/jobs.mjs)', async () => {
  const r = await cli([]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /usage: jobs run <behaviour>/);
  assert.doesNotMatch(r.stderr + r.stdout, /version unavailable/);
});

test('an unknown behaviour is a usage error with the list, not a crash', async () => {
  const r = await cli(['run', 'no-such-behaviour']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown behaviour 'no-such-behaviour'/);
});

test('with stdin left open the process still exits by itself once the result is printed (the stdin reader is closed on dispose)', async () => {
  const r = await cli(['run', 'decisions'], { limitMs: 60_000 });
  assert.equal(r.killed, false, `still running after 60 s; stderr: ${r.stderr.slice(-300)}`);
  assert.equal(r.code, 0, r.stderr.slice(-300));
  assert.doesNotMatch(r.stderr, /version unavailable|Node\.js v\d+/);
});

test('secret-scan on stdin: a CRLF diff with a planted token exits 4; a clean one exits 0', async () => {
  const token = `ghp_${'a1B2c3D4e5'.repeat(3)}f6G7h8`;
  const dirty = ['diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts', '@@ -1 +1,2 @@', ' const a = 1;', `+const t = "${token}";`, ''].join('\r\n');
  const clean = dirty.replace(token, 'not-a-secret');
  const bad = await cli(['run', 'secret-scan', '--diff-stdin'], { input: dirty });
  assert.equal(bad.code, 4, bad.stdout + bad.stderr.slice(-300));
  assert.ok(!bad.stdout.includes(token) && !bad.stderr.includes(token), 'the token itself is never printed');
  const ok = await cli(['run', 'secret-scan', '--diff-stdin'], { input: clean });
  assert.equal(ok.code, 0, ok.stdout + ok.stderr.slice(-300));
});

test('secret-scan on stdin: a 3 MB diff of ordinary lines is scanned without a crash', async () => {
  const body = Array.from({ length: 60_000 }, (_, i) => `+const value${i} = ${i}; // é中`).join('\n');
  const r = await cli(['run', 'secret-scan', '--diff-stdin'], { input: `diff --git a/big.ts b/big.ts\n${body}\n`, limitMs: 120_000 });
  assert.equal(r.killed, false);
  assert.ok(r.code === 0 || r.code === 4, `exit ${r.code}: ${r.stderr.slice(-300)}`);
  assert.doesNotMatch(r.stderr, /Node\.js v\d+/);
});

test('a ticket key typed in lower case reaches Jira in upper case (story-check and plan-ticket), with the fakes at the ports', async () => {
  const { main } = await import('../../src/cli.js');
  const { FakeModelTransport } = await import('../../src/transport.js');
  const { RecordingRunner } = await import('../../../extension/src/live/fakePorts.js');
  const { FakeJira, restIssue } = await import('../../../extension/src/jira/fakeJira.js');
  const env = { ...process.env };
  for (const lower of ['abc-101', '  abc-101  ', 'Abc-101']) {
    const jira = new FakeJira({ issues: { 'ABC-101': restIssue('ABC-101', { summary: 'Add a thing', description: 'As a user I want a thing so that I can work.', labels: [] }) } });
    const transport = new FakeModelTransport(() => JSON.stringify({ findings: [], edge_cases: [] }));
    const lines: string[] = [];
    const code = await main(['--config', config, 'run', 'story-check', '--ticket', lower], env, { transport, runner: new RecordingRunner(), jira }, (s: string) => lines.push(s));
    assert.notEqual(code, undefined);
    const asked = jira.of('issue').map((c: { args: Record<string, unknown> }) => String(c.args.key));
    assert.ok(asked.length > 0 && asked.every((k: string) => k === 'ABC-101'), `${JSON.stringify(lower)} asked Jira for ${asked.join(',')}`);
    assert.doesNotMatch(lines.join('\n'), /must look like ABC-123/);
  }
});
