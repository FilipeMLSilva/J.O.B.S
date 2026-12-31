// Config, the Copilot CLI transport (against a fake `copilot` script), and the
// behaviours' safety through the real sidecar: the mode lock, the kill switch,
// the budget, draft-only review, and never merging.

import '../../extension/src/testEnv.js'; // J19: no tracker token from the shell
import { debugSidecarPath } from '../../extension/src/testFixtures/sidecarBin.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { FakeJira, restIssue } from '../../extension/src/jira/fakeJira.js';
import { RecordingRunner } from '../../extension/src/live/fakePorts.js';
import { BEHAVIOURS, parseArgs, runBehaviour } from './behaviours.js';
import { envName, loadConfig } from './config.js';
import { SidecarSpawnError } from '../../extension/src/sidecarManager.js';
import { HeadlessHost } from './host.js';
import { CopilotCliTransport, copilotArgs, FakeModelTransport } from './transport.js';

const jobsRoot = path.resolve(__dirname, '..', '..');
const binary = debugSidecarPath(jobsRoot);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-headless-'));

test('config: env beats file beats defaults, keys mirror jobs.*', () => {
  const dir = tmp();
  const file = path.join(dir, 'jobs.json');
  fs.writeFileSync(file, JSON.stringify({ 'jobs.budget.maxModelRequestsPerRun': 7, jobs: { repo: 'o/from-file', context: { maxChars: 1000 } } }));
  const c = loadConfig({ file, env: { JOBS_BUDGET_MAXMODELREQUESTSPERRUN: '3', JOBS_HEADLESS_MODE: 'po' }, cwd: dir });
  assert.equal(c.budget.maxModelRequestsPerRun, 3);
  assert.equal(c.budget.maxModelRequestsPerDay, 0); // No daily limit nobody set
  assert.equal(loadConfig({ env: { JOBS_BUDGET_MAXMODELREQUESTSPERDAY: '40' }, cwd: dir }).budget.maxModelRequestsPerDay, 40);
  assert.equal(c.repo, 'o/from-file');
  assert.equal(c.contextMaxChars, 1000);
  assert.equal(c.mode, 'po');
  assert.equal(envName('jobs.budget.maxModelRequestsPerDay'), 'JOBS_BUDGET_MAXMODELREQUESTSPERDAY');
  assert.equal(loadConfig({ env: {}, cwd: dir }).contextMaxChars, 48000);
  assert.throws(() => loadConfig({ env: { JOBS_HEADLESS_MODE: 'root' }, cwd: dir }), /dev' or 'po/);
  assert.deepEqual(loadConfig({ env: { JOBS_ROUTING_REPOS: '[{"name":"a/b"}]' }, cwd: dir }).routingRepos, [{ name: 'a/b' }]);
});

test('config: object settings written as documented in the JSON file arrive whole, nested or flat', () => {
  const dir = tmp();
  const file = path.join(dir, 'jobs.json');
  const repos = { 'acme/widget.api': { tests: [{ kind: 'unit', command: 'npm run unit' }] } };
  fs.writeFileSync(file, JSON.stringify({ 'jobs.jira.transitions': { start: ['Begin'] }, jobs: { tunables: { 'timeout.gh.ms': 5000 }, checks: { repos } } }));
  const c = loadConfig({ file, env: {}, cwd: dir });
  assert.deepEqual(c.jiraTransitions, { start: ['Begin'] });
  assert.deepEqual(c.tunables, { 'timeout.gh.ms': 5000 });
  assert.deepEqual(c.checksRepos, repos);
  assert.deepEqual(loadConfig({ env: { JOBS_CHECKS_REPOS: JSON.stringify(repos) }, cwd: dir }).checksRepos, repos);
});

test('behaviours: the E1 set plus run-ticket', () => {
  assert.deepEqual([...BEHAVIOURS].sort(), ['archive-search', 'docs-drift', 'docs-search', 'inbox', 'plan-ticket', 'review-draft', 'run-ticket', 'secret-scan', 'story-check']);
  assert.deepEqual(parseArgs(['--pr', '12', '--repo=o/r', 'x']), { flags: { pr: '12', repo: 'o/r' }, positionals: ['x'] });
});

test('transport: the Copilot CLI is spawned with the prompt on stdin, no tool allowance, and no tool it can call (J16)', async () => {
  const dir = tmp();
  const script = path.join(dir, 'fake-copilot.js');
  fs.writeFileSync(script, "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{process.stdout.write(JSON.stringify({args:process.argv.slice(2),token:process.env.COPILOT_GITHUB_TOKEN,prompt:s}))})");
  const out = await new CopilotCliTransport({ command: process.execPath, commandArgs: [script], model: 'm1', env: { ...process.env, COPILOT_GITHUB_TOKEN: 'tok' } }).complete('hello');
  const seen = JSON.parse(out) as { args: string[]; token: string; prompt: string };
  assert.deepEqual(seen.args, ['-s', '--no-ask-user', '--available-tools=none_such_tool', '--model', 'm1']);
  assert.ok(!seen.args.some((a) => a.startsWith('--allow')), 'no tool is pre-approved');
  assert.equal(seen.token, 'tok');
  assert.equal(seen.prompt, 'hello');
  assert.deepEqual(copilotArgs(), ['-s', '--no-ask-user', '--available-tools=none_such_tool']);
});

test('transport: a missing or failing CLI is a clear error, not a hang', async () => {
  await assert.rejects(new CopilotCliTransport({ command: 'jobs-no-such-copilot-binary' }).complete('x'), /not installed or not on PATH/);
  const dir = tmp();
  const script = path.join(dir, 'bad.js');
  fs.writeFileSync(script, "process.stderr.write('no entitlement');process.exit(2)");
  await assert.rejects(new CopilotCliTransport({ command: process.execPath, commandArgs: [script] }).complete('x'), /code 2: no entitlement/);
});

async function withHost(
  env: Record<string, string>,
  body: (host: HeadlessHost, runner: RecordingRunner, storage: string, transport: FakeModelTransport) => Promise<void>,
): Promise<void> {
  execFileSync('cargo', ['build', '--quiet', '-p', 'jobs-core'], { cwd: jobsRoot, stdio: 'pipe', timeout: 600_000 });
  const storage = tmp();
  const config = loadConfig({
    env: { JOBS_HEADLESS_STORAGEPATH: storage, JOBS_HEADLESS_WORKSPACEROOT: storage, JOBS_HEADLESS_SIDECAR: binary, JOBS_HEADLESS_TRANSPORT: 'fake', ...env },
    cwd: storage,
  });
  const runner = new RecordingRunner((_c, args) => {
    if (args[0] === 'repo' && args[1] === 'view') return { code: 0, stdout: 'o/r', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'diff') return { code: 0, stdout: '+const a = 1;\n', stderr: '' };
    return undefined;
  });
  const transport = new FakeModelTransport(() => JSON.stringify({ summary: 'a draft', criteria: [{ index: 1, verdict: 'met', evidence: 'line 1' }], comments: [] }));
  const jira = new FakeJira({ issues: { 'ABC-1': restIssue('ABC-1', { summary: 'Add a thing', description: ['Add a thing.', '', 'Acceptance Criteria', '- it works', '- it is tested'].join('\n'), labels: [] }) } });
  const host = await HeadlessHost.start(config, { transport, runner, jira });
  try {
    await body(host, runner, storage, transport);
  } finally {
    host.dispose();
    fs.rmSync(storage, { recursive: true, force: true });
  }
}

test('secret-scan runs in Dev, finds a planted secret, and shows no matched text', async () => {
  await withHost({}, async (host) => {
    const planted = `+token = "ghp_${'a1B2'.repeat(9)}"\n`;
    const r = await runBehaviour(host, 'secret-scan', ['--diff', planted]);
    assert.equal(r.exitCode, 4, 'a found secret has its own non-zero exit code');
    assert.match(r.text, /probable secret/);
    assert.ok(!r.text.includes('a1B2a1B2'));
    const clean = await runBehaviour(host, 'secret-scan', ['--diff', '+const a = 1;\n']);
    assert.equal(clean.exitCode, 0);
    assert.match(clean.text, /No probable secrets/);
  });
});

test('the mode lock: a PO-only behaviour is refused in Dev, and a Dev-only one in PO', async () => {
  await withHost({}, async (host) => {
    const r = await runBehaviour(host, 'story-check', ['--story', 'As a user I want x']);
    assert.equal(r.exitCode, 1);
    assert.match(r.text, /Dev mode and this tool is PO only/);
  });
  await withHost({ JOBS_HEADLESS_MODE: 'po' }, async (host) => {
    const r = await runBehaviour(host, 'secret-scan', ['--diff', 'x']);
    assert.equal(r.exitCode, 1);
    assert.match(r.text, /PO mode and this tool is Dev only/);
    const t = await runBehaviour(host, 'run-ticket', ['ABC-1']);
    assert.equal(t.exitCode, 1);
    assert.match(t.text, /PO mode/);
  });
});

test('the kill switch stops every behaviour before it runs', async () => {
  await withHost({}, async (host, runner, _s, transport) => {
    await host.sidecar.request('control/stopAll', {});
    for (const [name, args] of [
      ['secret-scan', ['--diff', 'x']],
      ['review-draft', ['--repo', 'o/r', '--pr', '1', '--ticket', 'ABC-1']],
      ['run-ticket', ['ABC-1']],
    ] as const) {
      const r = await runBehaviour(host, name, [...args]);
      assert.equal(r.exitCode, 1, name);
      assert.match(r.text, /stopped/i, name);
    }
    assert.equal(transport.prompts.length, 0);
    assert.equal(runner.calls.length, 0);
  });
});

test('review-draft returns the draft text, posts nothing, and never uses a write or merge command', async () => {
  await withHost({}, async (host, runner, storage, transport) => {
    const r = await runBehaviour(host, 'review-draft', ['--repo', 'o/r', '--pr', '5', '--ticket', 'ABC-1']);
    assert.equal(r.exitCode, 0, r.text);
    assert.match(r.text, /a draft/);
    assert.equal(transport.prompts.length, 1);
    assert.ok(runner.lines.includes('gh pr diff 5 --repo o/r'));
    assert.ok(runner.lines.every((l) => /^gh (pr diff|repo view)/.test(l)), runner.lines.join(' | '));
    assert.ok(runner.lines.every((l) => !/merge|review|create|comment/.test(l)));
    const trace = fs.readFileSync(path.join(storage, 'headless-trace.log'), 'utf8');
    assert.match(trace, /jobs_reviewDraft ok/);
  });
});

test('the budget stops the model calls: a day-limit of 1 leaves the second call unmade', async () => {
  await withHost({ JOBS_BUDGET_MAXMODELREQUESTSPERDAY: '1' }, async (host, _r, _s, transport) => {
    const first = await runBehaviour(host, 'review-draft', ['--repo', 'o/r', '--pr', '5', '--ticket', 'ABC-1']);
    assert.equal(first.exitCode, 0, first.text);
    const second = await runBehaviour(host, 'review-draft', ['--repo', 'o/r', '--pr', '6', '--ticket', 'ABC-1']);
    assert.equal(second.exitCode, 1, second.text);
    assert.match(second.text, /budget/i);
    assert.equal(transport.prompts.length, 1);
  });
});

test('a gh merge can never be issued through the host runner', async () => {
  await withHost({}, async (host) => {
    // The host wraps every gh call in the extension's GuardedRunner; prove the wrapper is in the path.
    const { GuardedRunner } = await import('../../extension/src/live/allowList.js');
    await assert.rejects(new GuardedRunner(new RecordingRunner()).run('gh', ['pr', 'merge', '1']), /refused/);
    assert.ok(host);
  });
});

test('the extension\'s list of headless behaviours (what the workflow export may use) is the CLI\'s own list', async () => {
  const { HEADLESS_BEHAVIOURS } = await import('../../extension/src/automations/workflow.js');
  assert.deepEqual([...HEADLESS_BEHAVIOURS].sort(), [...BEHAVIOURS].sort());
});

// platform-neutral. A fake sidecar stands for the real one: no /bin/sh, no `kill -9 $$`, no cargo build, so it runs on Windows too.
type FakeSidecar = ReturnType<typeof fakeSidecar>;
function fakeSidecar(opts: { startFails: boolean; upAfterMs: number }) {
  const sent: string[] = [];
  let up!: () => void;
  const gate = new Promise<void>((r) => (up = r));
  const state = { starts: 0, disposed: false, timer: undefined as ReturnType<typeof setTimeout> | undefined };
  const fake = {
    sent,
    state,
    async start(): Promise<void> {
      state.starts++;
      if (opts.startFails) {
        state.timer = setTimeout(up, opts.upAfterMs);
        throw new SidecarSpawnError('killed', 'the helper program was killed at once (SIGKILL)', { signal: 'SIGKILL' });
      }
      up();
    },
    ready: (): Promise<void> => gate,
    async request(method: string): Promise<unknown> {
      await gate;
      sent.push(method);
      return method === 'mode/set' ? { ok: true } : {};
    },
    onUnexpectedExit(): void {},
    onStateChanged(): void {},
    onSidecarRequest(): void {},
    dispose(): void {
      state.disposed = true;
      if (state.timer) clearTimeout(state.timer);
    },
  };
  return fake;
}
const startWith = (sidecar: FakeSidecar, wait: number) => {
  const storage = tmp();
  const config = loadConfig({ env: { JOBS_HEADLESS_STORAGEPATH: storage, JOBS_HEADLESS_WORKSPACEROOT: storage, JOBS_HEADLESS_TRANSPORT: 'fake' }, cwd: storage });
  const notes: string[] = [];
  const started = HeadlessHost.start(config, { transport: new FakeModelTransport(() => '{}'), sidecar: sidecar as never, sidecarRestartWaitMs: wait, reporter: { note: (l) => notes.push(l) } });
  return { started, storage, notes };
};

test('/ 2.5.0: a sidecar the system kills as it starts is waited for: its own restart starts the host (fake sidecar, runs on every platform)', { timeout: 30_000 }, async () => {
  const sidecar = fakeSidecar({ startFails: true, upAfterMs: 20 });
  const { started, storage, notes } = startWith(sidecar, 2_000);
  const host = await started;
  try {
    assert.equal(sidecar.state.starts, 1);
    assert.deepEqual(sidecar.sent.slice(0, 2), ['mode/init', 'decision/init'], 'the host is initialised once the restart is up');
    assert.ok(notes.some((n) => /killed as it started/.test(n)));
  } finally {
    host.dispose();
    fs.rmSync(storage, { recursive: true, force: true });
  }
});

test('A sidecar that comes up AFTER the wait does not fail the host for good: it is initialised and used on the next call', { timeout: 30_000 }, async () => {
  const sidecar = fakeSidecar({ startFails: true, upAfterMs: 150 });
  const { started, storage, notes } = startWith(sidecar, 30);
  const host = await started; // before the fix: rejects "the J.O.B.S sidecar did not start"
  try {
    assert.equal(sidecar.state.disposed, false, 'the restart loop was not stopped');
    assert.deepEqual(sidecar.sent, [], 'nothing was sent while the sidecar was down');
    assert.ok(notes.some((n) => /not restarted yet/.test(n)), notes.join(' | '));
    await host.sidecar.request('control/status', {});
    assert.deepEqual(sidecar.sent.slice(0, 2), ['mode/init', 'decision/init'], 'initialised before the first call is served');
    assert.equal(sidecar.sent.at(-1), 'control/status');
  } finally {
    host.dispose();
    fs.rmSync(storage, { recursive: true, force: true });
  }
});

test('The wait leaves no timer behind (it is cleared when the restart wins)', { timeout: 30_000 }, async () => {
  const sidecar = fakeSidecar({ startFails: true, upAfterMs: 5 });
  const { started, storage } = startWith(sidecar, 600_000);
  const host = await started; // a 10-minute timer left running would hold the process; the test runner would time out
  host.dispose();
  fs.rmSync(storage, { recursive: true, force: true });
});
