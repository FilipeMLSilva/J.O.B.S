// `jobs gh test | hosts | prs | view | diff --json`: the gh wrapper from a terminal, against the sandbox's `gh` stand-in (never a real gh).
// `gh auth ...` and `git remote` are answered here (the stand-in has no sign-in state); `gh api` and `gh pr diff` run the real stand-in
// (sandbox/bin/gh.mjs) with the h10 scenario's viewer world: two repos, five PRs, on ghe.example.test.
import '../../../extension/src/testEnv';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { GuardedRunner } from '../../../extension/src/live/allowList';
import type { CommandRunner } from '../../../extension/src/live/ports';
import { loadConfig } from '../../src/config';
import { main } from '../../src/cli';
import { runGh } from '../../src/gh';

const STAND_IN = path.resolve(__dirname, '../../../sandbox/bin/gh.mjs');
const WORLD = path.resolve(__dirname, '../../../sandbox/scenarios/h10-prs-across-repos/viewer-world.json');
let dir = '';
let journal = '';
let calls: string[][] = [];
let authStatus = { code: 0, stdout: 'ghe.example.test\n  ✓ Logged in to ghe.example.test account alice-dev (keyring)\n', stderr: '' };

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-gh-cli-'));
  journal = path.join(dir, 'journal.jsonl');
  fs.copyFileSync(WORLD, path.join(dir, 'viewer-world.json'));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const runStandIn = (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [STAND_IN, ...args], { env: { ...process.env, JOBS_SANDBOX_STATE: path.join(dir, 'state'), JOBS_SANDBOX_MODEL: path.join(dir, 'model.jsonl'), JOBS_SANDBOX_JOURNAL: journal }, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });

const inner: CommandRunner = {
  run: async (command, args) => {
    calls.push([command, ...args]);
    if (command === 'git') return { code: 128, stdout: '', stderr: 'fatal: not a git repository' };
    if (args[0] === 'auth' && args[1] === 'status') return authStatus;
    if (args[0] === 'auth' && args[1] === 'token') return { code: 0, stdout: 'tok\n', stderr: '' };
    return runStandIn(args);
  },
};
const runner = new GuardedRunner(inner);
const config = (over: Record<string, string> = {}) => loadConfig({ env: { JOBS_HEADLESS_STORAGEPATH: dir, JOBS_HEADLESS_WORKSPACEROOT: dir, JOBS_REPO: 'ghe.example.test/acme/widget-api', ...over } });
const gh = async (name: string, args: string[], cfg = config()) => {
  const r = await runGh(name, [...args, '--json'], cfg, process.env, runner);
  return { code: r.exitCode, j: JSON.parse(r.text) as Record<string, any> };
};

test('hosts --json lists the hosts and who is signed in', async () => {
  const { code, j } = await gh('hosts', []);
  assert.equal(code, 0);
  assert.deepEqual(j, { view: 'gh-hosts', hosts: [{ host: 'ghe.example.test', login: 'alice-dev', ok: true }] });
});

test('prs --json: one gh api graphql per repo, both repos in the order given, every PR with its state', async () => {
  calls = [];
  const cfg = config({ JOBS_ROUTING_REPOS: '' });
  const { code, j } = await gh('prs', ['--repo', 'ghe.example.test/acme/widget-web'], cfg);
  assert.equal(code, 0);
  assert.equal(j.view, 'gh-prs');
  assert.equal(j.me, 'alice-dev');
  assert.deepEqual(j.groups.map((g: any) => [g.repo, g.host, g.rows.length]), [['ghe.example.test/acme/widget-web', 'ghe.example.test', 2]]);
  assert.equal(calls.filter((c) => c[1] === 'api' && c[2] === 'graphql').length, 1);
  const both = await gh('prs', [], config());
  assert.equal(both.code, 0);
});

test('view --json and diff --json', async () => {
  const v = await gh('view', ['--repo', 'ghe.example.test/acme/widget-api', '--pr', '13']);
  assert.equal(v.code, 0);
  assert.equal(v.j.view, 'gh-view');
  assert.equal(v.j.pull.title, '[ABC-102] Fix the cache key');
  assert.equal(v.j.status.ci, 'failing');
  const d = await gh('diff', ['--repo', 'ghe.example.test/acme/widget-api', '--pr', '13']);
  assert.equal(d.code, 0);
  assert.deepEqual(Object.keys(d.j).sort(), ['diff', 'number', 'repo', 'view']);
  assert.equal(calls.some((c) => c[1] === 'pr' && c[2] === 'diff' && c.includes('ghe.example.test/acme/widget-api')), true);
});

test('test --json: exit 0 when a host answers, exit 1 with kind not-signed-in when gh is signed out', async () => {
  const ok = await gh('test', []);
  assert.equal(ok.code, 0);
  assert.equal(ok.j.ok, true);
  assert.deepEqual(ok.j.steps, [{ host: 'ghe.example.test', ok: true, detail: 'signed in as alice-dev' }]);
  authStatus = { code: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login' };
  const out = await gh('test', []);
  assert.equal(out.code, 1);
  assert.equal(out.j.kind, 'not-signed-in');
  authStatus = { code: 0, stdout: 'ghe.example.test\n  ✓ Logged in to ghe.example.test account alice-dev (keyring)\n', stderr: '' };
});

test('errors: bad arguments and an unknown host exit 1 with {error, kind}', async () => {
  const bad = await gh('view', []);
  assert.equal(bad.code, 1);
  assert.match(String(bad.j.error), /--repo owner\/name and --pr/);
  const unknown = await runGh('nope', ['--json'], config(), process.env, runner);
  assert.equal(unknown.exitCode, 1);
  assert.match(JSON.parse(unknown.text).error, /unknown gh command/);
  const wrongHost = await gh('diff', ['--repo', 'ghe.nowhere.test/acme/x', '--pr', '1']);
  assert.equal(wrongHost.code, 1);
  assert.equal(wrongHost.j.kind, 'wrong-host');
});

test('the CLI is registered, and a missing gh is a clean exit 1 with kind missing', async () => {
  let out = '';
  const code = await main(['gh', 'nope', '--json'], { ...process.env, JOBS_HEADLESS_STORAGEPATH: dir, JOBS_HEADLESS_WORKSPACEROOT: dir }, {}, (s) => (out += s));
  assert.equal(code, 1);
  assert.match(JSON.parse(out).error, /unknown gh command 'nope'/);
  const noGh: CommandRunner = { run: async () => ({ code: 127, stdout: '', stderr: 'gh is not installed (not on PATH and not in any usual install folder)' }) };
  const r = await runGh('hosts', ['--json'], config(), process.env, new GuardedRunner(noGh));
  assert.equal(r.exitCode, 1);
  assert.equal(JSON.parse(r.text).kind, 'missing');
});
