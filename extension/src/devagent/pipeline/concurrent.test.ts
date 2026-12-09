// Pipeline runs side by side. Two sessions on different tickets of ONE repo, each in its own worktree, with its own ledger row,
// approvals, transcript and branch; a decision pending in one run bumps THAT row to Needs you while the other goes on; the same ticket twice
// is refused; the kill switch is global (it holds for every run); each run's worktree is cleaned up only by its own delivery.
// REAL git, a bare origin, scripted writer / gh / checks.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryLedgerStore, WorkLedger } from '../../cockpit/ledger.js';
import type { CommandResult } from '../../wizard/types.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import type { DevAgentInput, DevAgentResult, DevAgentUi } from '../engine.js';
import { killGate } from '../killGate.js';
import { PipelineGit } from './gitOps.js';
import { ledgerUiFor } from './ledgerUi.js';
import { DEFAULT_PR_TITLE } from './publish.js';
import { RunRegistry, withTicketClaim } from './runs.js';
import type { ApprovalPort } from '../../autonomy/approvals.js';
import { PipelineSession, type PipelineLocalResult } from './session.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

interface World {
  root: string;
  repo: string;
  origin: string;
  storage: string;
  done: () => void;
}

function makeWorld(): World {
  const p = cloneWorld('jobs-conc-', 'conc', (root) => {
    const repo = join(root, 'widget-app');
    const origin = join(root, 'origin.git');
    const storage = join(root, 'storage');
    mkdirSync(repo);
    mkdirSync(storage);
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(repo, 'init', '-q', '-b', 'main');
    for (const [k, v] of [['user.email', 'dev@example.invalid'], ['user.name', 'Dev'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']] as const) git(repo, 'config', k, v);
    writeFileSync(join(repo, 'README.md'), 'widget-app\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'ABC-1 initial');
    git(repo, 'remote', 'add', 'origin', origin.replace(/\\/g, '/'));
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'remote', 'set-head', 'origin', 'main');
    return { root, repo, origin, storage };
  });
  return { ...p, done: () => rmSync(p.root, { recursive: true, force: true }) };
}

const branchOf = (key: string): string => `feature/${key}-add-a-thing`;

/** An approval that waits on a promise the test releases, so two runs can be held at different points. */
class GatedUi implements DevAgentUi {
  asked: string[] = [];
  private held = new Map<RegExp, Promise<void>>();
  pending: string[] = [];
  constructor(
    private readonly answer: (title: string) => boolean = () => true,
    private readonly enter: (title: string) => void = () => undefined,
  ) {}
  hold(re: RegExp, until: Promise<void>): void {
    this.held.set(re, until);
  }
  async confirm(title: string): Promise<boolean> {
    this.asked.push(title);
    this.enter(title);
    const gate = [...this.held.entries()].find(([re]) => re.test(title))?.[1];
    if (gate) {
      this.pending.push(title);
      await gate;
      this.pending = this.pending.filter((t) => t !== title);
    }
    return this.answer(title);
  }
  info(): void {}
  warn(): void {}
  error(): void {}
}

function sessionFor(w: World, key: string, ui: DevAgentUi, extra: { cleanup?: boolean } = {}) {
  const traces: string[] = [];
  const runner = new NodeCommandRunner();
  const engineCalls: DevAgentInput[] = [];
  const session = new PipelineSession({
    engine: {
      async run(input: DevAgentInput): Promise<DevAgentResult> {
        engineCalls.push(input);
        const dir = input.cwd ?? w.repo;
        mkdirSync(join(dir, 'src'), { recursive: true });
        writeFileSync(join(dir, 'src', `${key}.js`), `module.exports = '${key}';\n`);
        return { kind: 'applied', summary: `Add ${key}.`, files: [{ path: `src/${key}.js`, added: 1, removed: 0 }], uncommitted: [`src/${key}.js`] };
      },
    },
    git: new PipelineGit(runner, w.repo),
    root: w.repo,
    worktrees: { gitFor: (p) => new PipelineGit(runner, p), cleanup: { enabled: () => extra.cleanup !== false } },
    tickets: { getTicket: async (id) => ({ id, title: 'Add a thing', description: `Acceptance criteria:\nACC-1: ${id} exists.`, repo: 'acme/widget-app', labels: [] }) },
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        if (method === 'adhoc/branchName') return { branch: branchOf((params as { key: string }).key.toUpperCase()) } as T;
        if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
        if (method === 'devagent/validate') return { status: 'validated', verdicts: [{ acc: 'ACC-1', met: true, reason: 'read it' }] } as T;
        throw new Error(`unscripted ${method}`);
      },
    },
    storagePath: w.storage,
    ui,
    settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }),
    trace: (l) => traces.push(`${key}: ${l}`),
    checks: { runner: { run: async () => ({ code: 0, output: 'ok', timedOut: false, ms: 1 }) }, root: w.repo, commands: async () => ({ test: 'npm test', source: 'the repo profile' }), checkout: (r) => ({ cwd: r ?? w.repo, addDirs: [] }) },
    publish: {
      cwd: w.repo,
      repo: async () => 'ghe.example.test/acme/widget-app',
      settings: () => ({ prTitle: DEFAULT_PR_TITLE, allowWithoutAsking: false }),
      now: () => new Date('2026-10-19T09:00:00.000Z'),
      gh: {
        async run(command: string, args: string[]): Promise<CommandResult> {
          assert.equal(command, 'gh');
          if (args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
          if (args[1] === 'create') return { code: 0, stdout: `https://ghe.example.test/acme/widget-app/pull/${key.slice(4)}\n`, stderr: '' };
          return { code: 1, stdout: '', stderr: 'unscripted' };
        },
      },
    },
  });
  return { session, traces, engineCalls };
}

const wt = (w: World, key: string): string => join(w.root, 'widget-app-worktrees', `feature-${key}-add-a-thing`);

test('two tickets at once: each run has its own worktree, branch, commit, pull request and transcript; neither sees the other\'s files; the folder is untouched', async () => {
  const w = makeWorld();
  try {
    const ui = (): GatedUi => new GatedUi();
    const a = sessionFor(w, 'ABC-123', ui());
    const b = sessionFor(w, 'ABC-124', ui());
    const [ra, rb] = await Promise.all([a.session.run({ ticketKey: 'ABC-123' }), b.session.run({ ticketKey: 'ABC-124' })]);
    assert.equal(ra.kind, 'delivered', JSON.stringify(ra));
    assert.equal(rb.kind, 'delivered', JSON.stringify(rb));
    assert.equal(ra.kind === 'delivered' && ra.prUrl, 'https://ghe.example.test/acme/widget-app/pull/123');
    assert.equal(rb.kind === 'delivered' && rb.prUrl, 'https://ghe.example.test/acme/widget-app/pull/124');
    // Each branch holds only its own commit.
    for (const key of ['ABC-123', 'ABC-124']) {
      const other = key === 'ABC-123' ? 'ABC-124' : 'ABC-123';
      const files = git(w.origin, 'ls-tree', '-r', '--name-only', branchOf(key)).split(/\r?\n/);
      assert.ok(files.includes(`src/${key}.js`), key);
      assert.ok(!files.includes(`src/${other}.js`), `${key} does not carry ${other}'s work`);
    }
    // The writers were told two different folders.
    assert.notEqual(a.engineCalls[0]!.cwd, b.engineCalls[0]!.cwd);
    // Each ticket has its own transcript, and `submission.md` is the latest.
    for (const key of ['ABC-123', 'ABC-124']) assert.match(readFileSync(join(w.storage, `submission-${key}.md`), 'utf8'), new RegExp(`submission transcript: ${key}`));
    assert.match(readFileSync(join(w.storage, 'submission.md'), 'utf8'), /submission transcript: ABC-12[34]/);
    // Delivered runs keep their worktrees until their pull requests are merged (the merge cleanup removes them).
    assert.ok(existsSync(wt(w, 'ABC-123')) && existsSync(wt(w, 'ABC-124')));
    assert.equal(git(w.repo, 'branch', '--show-current'), 'main');
    assert.equal(git(w.repo, 'status', '--porcelain'), '');
  } finally {
    w.done();
  }
});

test('a decision pending in one run bumps THAT run\'s row to Needs you while the other run goes on and finishes; answering clears only that row', async () => {
  const w = makeWorld();
  try {
    const ledger = new WorkLedger(new MemoryLedgerStore(), () => Date.parse('2026-10-19T09:00:00Z'));
    ledger.startRun('ABC-123', 'one');
    ledger.startRun('ABC-124', 'two');
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const slow = new GatedUi();
    slow.hold(/commit and push/, hold);
    const fast = new GatedUi();
    const a = sessionFor(w, 'ABC-123', ledgerUiFor(slow, ledger, 'ABC-123'), { cleanup: false });
    const b = sessionFor(w, 'ABC-124', ledgerUiFor(fast, ledger, 'ABC-124'), { cleanup: false });
    const ra = a.session.run({ ticketKey: 'ABC-123' });
    const rb = await b.session.run({ ticketKey: 'ABC-124' });
    assert.equal(rb.kind, 'delivered', 'the second ticket finished while the first waited');
    const row = (k: string) => ledger.list().find((r) => r.key === k)!;
    for (let i = 0; i < 200 && row('ABC-123').status !== 'waiting'; i++) await new Promise<void>((r) => setTimeout(r, 25));
    assert.equal(row('ABC-123').status, 'waiting', 'the first row is Needs you');
    assert.equal(row('ABC-123').gate, 'decision');
    assert.match(row('ABC-123').gateText ?? '', /commit and push 1 file in 1 repo \(feature\/ABC-123/);
    assert.equal(row('ABC-124').gate, undefined, 'the second row never needed the person');
    release();
    const done = await ra;
    assert.equal(done.kind, 'delivered');
    assert.equal(row('ABC-123').status, 'running', 'answered: that row is Running again');
    assert.equal(row('ABC-123').gate, undefined);
  } finally {
    w.done();
  }
});

test('the kill switch is global: while it is engaged neither run is asked anything or commits; Resume lets both go on', async () => {
  const w = makeWorld();
  try {
    let stopped: string | undefined = 'stopped by Stop all';
    const warnings: string[] = [];
    const asked: string[] = [];
    const gate = (key: string): DevAgentUi => {
      const inner = new GatedUi((t) => (asked.push(`${key}:${t}`), true));
      const ui: DevAgentUi = { confirm: killGate(() => stopped, (m) => warnings.push(m), (t) => inner.confirm(t)), info() {}, warn() {}, error() {} };
      return ui;
    };
    const a = sessionFor(w, 'ABC-123', gate('ABC-123'), { cleanup: false });
    const b = sessionFor(w, 'ABC-124', gate('ABC-124'), { cleanup: false });
    const [ra, rb] = await Promise.all([a.session.run({ ticketKey: 'ABC-123' }), b.session.run({ ticketKey: 'ABC-124' })]);
    for (const r of [ra, rb]) assert.equal(r.kind, 'uncommitted', JSON.stringify(r));
    assert.deepEqual(asked, [], 'no question reached the person');
    assert.equal(warnings.length, 2, 'each run was told');
    assert.equal(git(w.repo, 'log', '--all', '--format=%s').split(/\r?\n/).filter((s) => /ABC-12[34]/.test(s)).length, 0);
    stopped = undefined; // Resume
    const [rc, rd] = await Promise.all([a.session.run({ ticketKey: 'ABC-123' }), b.session.run({ ticketKey: 'ABC-124' })]);
    assert.deepEqual([rc.kind, rd.kind], ['delivered', 'delivered'], JSON.stringify([rc, rd]));
  } finally {
    w.done();
  }
});

test('one run per ticket: a second request for the same ticket is refused with a clear message and never starts; a different ticket is not blocked; the claim is released however the run ends', async () => {
  const reg = new RunRegistry(() => Date.parse('2026-10-19T09:30:00Z'));
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let started = 0;
  const first = withTicketClaim<PipelineLocalResult>(reg, 'abc-123', async () => (started++, await hold, { kind: 'refused', reason: 'x' }), (reason) => ({ kind: 'refused', reason }));
  const second = await withTicketClaim<PipelineLocalResult>(reg, 'ABC-123', async () => (started++, { kind: 'refused', reason: 'second ran' }), (reason) => ({ kind: 'refused', reason }));
  assert.equal(second.kind, 'refused');
  assert.match(second.kind === 'refused' ? second.reason : '', /ABC-123 is already running here \(started 09:30 UTC\).*One run per ticket at a time.*Nothing was started/);
  const other = await withTicketClaim<PipelineLocalResult>(reg, 'ABC-124', async () => (started++, { kind: 'refused', reason: 'other ran' }), (reason) => ({ kind: 'refused', reason }));
  assert.equal(other.kind === 'refused' && other.reason, 'other ran');
  assert.equal(started, 2, 'the refused request never started');
  assert.deepEqual(reg.running(), ['ABC-123']);
  release();
  await first;
  assert.deepEqual(reg.running(), []);
  // A run that throws releases its claim too.
  await assert.rejects(withTicketClaim(reg, 'ABC-125', async () => { throw new Error('boom'); }, () => 'refused'), /boom/);
  assert.deepEqual(reg.running(), []);
  const again = await withTicketClaim<PipelineLocalResult>(reg, 'ABC-123', async () => ({ kind: 'refused', reason: 'ran again' }), (reason) => ({ kind: 'refused', reason }));
  assert.equal(again.kind === 'refused' && again.reason, 'ran again');
});

test('RunRegistry: end() is idempotent and cannot free a later claim', () => {
  const reg = new RunRegistry();
  const c1 = reg.begin('ABC-1');
  assert.equal(c1.ok, true);
  if (!c1.ok) return;
  c1.end();
  const c2 = reg.begin('ABC-1');
  c1.end(); // a stale end must not release the new claim
  assert.equal(reg.begin('ABC-1').ok, false);
  assert.equal(c2.ok, true);
});

test('git writes to one repository go one after another (two worktree adds at once race on .git/config); other repositories are not held up; an error does not poison the queue', async () => {
  const { withRepoLock } = await import('./worktree.js');
  const log: string[] = [];
  const task = (name: string, ms: number, fail = false) => async () => {
    log.push(`start ${name}`);
    await new Promise((r) => setTimeout(r, ms));
    log.push(`end ${name}`);
    if (fail) throw new Error(name);
    return name;
  };
  const [a, b, c] = await Promise.allSettled([withRepoLock('/repo/one', task('a', 30, true)), withRepoLock('/repo/one', task('b', 5)), withRepoLock('/repo/two', task('c', 5))]);
  assert.equal(a.status, 'rejected');
  assert.equal(b.status, 'fulfilled', 'b still ran after a failed');
  assert.equal(c.status, 'fulfilled');
  assert.ok(log.indexOf('end a') < log.indexOf('start b'), 'same repository: b waited for a');
  assert.ok(log.indexOf('start c') < log.indexOf('end a'), 'another repository: c did not wait');
});

test('git made the worktree but could not write its tracking line (another process held .git/config): the worktree is used, with a warning', async () => {
  const { ensureWorktree } = await import('./worktree.js');
  const made: string[] = [];
  const fake = {
    remoteUrl: async () => 'origin-url',
    fetchOrigin: async () => ({ ok: true as const }),
    defaultBranch: async () => 'main',
    listWorktrees: async () => [],
    refSha: async () => undefined,
    remoteTrackingExists: async (b: string) => b === 'main',
    pruneWorktrees: async () => ({ ok: true as const }),
    removeWorktree: async () => ({ ok: true as const }),
    addWorktree: async (path: string) => {
      made.push(path);
      return { ok: false as const, message: "Preparing worktree (new branch 'x')\nerror: could not lock config file .git/config: File exists\nerror: unable to write upstream branch configuration" };
    },
  };
  const traces: string[] = [];
  const r = await ensureWorktree({
    originGit: fake as never,
    gitFor: () => ({}) as never,
    repoRoot: '/repo/one',
    branchName: async () => 'feature/ABC-1-x',
    trace: (l) => traces.push(l),
    locale: { exists: async (p) => made.includes(p), mkdirp: async () => undefined },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(traces.some((l) => /could not write its tracking line/.test(l)));
  // A different add failure is still a failure.
  const bad = await ensureWorktree({
    originGit: { ...fake, addWorktree: async () => ({ ok: false as const, message: 'fatal: already exists' }) } as never,
    gitFor: () => ({}) as never,
    repoRoot: '/repo/one',
    branchName: async () => 'feature/ABC-1-x',
    trace: () => undefined,
    locale: { exists: async () => false, mkdirp: async () => undefined },
  });
  assert.equal(bad.ok, false);
});

test('a read that meets another worktree\'s rewrite of the shared .git/config is tried again; a real failure and a `worktree add` are not', async () => {
  const replies: { code: number; stdout: string; stderr: string }[] = [];
  const calls: string[][] = [];
  const g = new PipelineGit({ run: async (_c, args) => (calls.push(args), replies.shift() ?? { code: 0, stdout: '', stderr: '' }) }, '/wt');
  const lock = { code: 128, stdout: '', stderr: "warning: unable to access '/r/.git/config': Permission denied\nfatal: unknown error occurred while reading the configuration files" };
  replies.push(lock, lock, { code: 0, stdout: 'abc1234\n', stderr: '' });
  assert.equal(await g.headSha(), 'abc1234');
  assert.equal(calls.length, 3, 'tried again twice, then succeeded');
  calls.length = 0;
  replies.push({ code: 128, stdout: '', stderr: 'fatal: not a git repository' });
  assert.equal(await g.headSha(), undefined);
  assert.equal(calls.length, 1, 'a real failure is not repeated');
  calls.length = 0;
  replies.push({ code: 128, stdout: '', stderr: 'error: could not lock config file .git/config: File exists' });
  const added = await g.addWorktree('/wt2', 'feature/x', 'origin/main');
  assert.equal(added.ok, false);
  assert.equal(calls.length, 1, '`worktree add` may have half-succeeded, so it is never repeated');
});

test('Start (N): two runs at once keep apart what each records: progress, setup state, questions and approvals; Stop on one row stops only that run', async () => {
  const { bindRun, emitPhase } = await import('./progress.js');
  const { SetupState } = await import('./setup.js');
  const { GateRegistry } = await import('./gates.js');
  const { stoppablePort, stoppableUi } = await import('./ledgerUi.js');
  const { clearItemStop, itemStopReason, stopItem } = await import('../../control/itemStops.js');
  const storage = mkdtempSync(join(tmpdir(), 'jobs-conc-state-'));
  try {
    // progress: each run's phases reach its own recorder only, written in between each other
    const seen: Record<string, string[]> = { a: [], b: [] };
    const rec = (k: 'a' | 'b') => ({ steps() {}, worktrees() {}, gateFiles() {}, progress: (p: { step: string; phases: { id: string }[] }[]) => void seen[k].push(p.flatMap((s) => s.phases.map((x) => x.id)).join(',')) });
    const offA = bindRun('run-ABC-123-x-1', rec('a'), () => undefined);
    const offB = bindRun('run-ABC-124-x-2', rec('b'), () => undefined);
    await Promise.all([
      (async () => { for (const id of ['a1', 'a2']) { emitPhase('run-ABC-123-x-1', 'development', { id, label: id, status: 'running' }); await new Promise((r) => setTimeout(r, 1)); } })(),
      (async () => { for (const id of ['b1', 'b2']) { emitPhase('run-ABC-124-x-2', 'development', { id, label: id, status: 'running' }); await new Promise((r) => setTimeout(r, 1)); } })(),
    ]);
    offA();
    offB();
    assert.deepEqual(seen, { a: ['a1', 'a1,a2'], b: ['b1', 'b1,b2'] });
    // setup state: one file per ticket, written at once, neither losing the other's
    await Promise.all([new SetupState(storage, 'ABC-123').record('widget-app', branchOf('ABC-123'), '/wt/123'), new SetupState(storage, 'ABC-124').record('widget-app', branchOf('ABC-124'), '/wt/124')]);
    assert.deepEqual((await new SetupState(storage, 'ABC-123').readAll()).worktrees, { 'widget-app': '/wt/123' });
    assert.deepEqual((await new SetupState(storage, 'ABC-124').readAll()).branches, { 'widget-app': branchOf('ABC-124') });
    // questions: each run's gate is its own; answering one leaves the other pending
    const gates = new GateRegistry();
    const ga = gates.register({ runId: 'run-a', step: 'validation', repos: [], key: 'ABC-123', title: 'a', message: '' });
    const gb = gates.register({ runId: 'run-b', step: 'validation', repos: [], key: 'ABC-124', title: 'b', message: '' });
    assert.equal(gates.answer('run-b', ga.gate.gateId, { action: 'approve' }).ok, false, 'a run cannot answer another run\'s question');
    assert.equal(gates.answer('run-a', ga.gate.gateId, { action: 'approve' }).ok, true);
    assert.deepEqual(gates.pending().map((g) => g.key), ['ABC-124']);
    assert.equal(gates.answer('run-b', gb.gate.gateId, { action: 'decline' }).ok, true, 'and the other run\'s answer is its own');
    // Stop on ABC-123's row: its questions and approvals are declined without asking; ABC-124 still asks
    const asked: string[] = [];
    const ui = (key: string) => stoppableUi<DevAgentUi>({ confirm: async (t) => (asked.push(`${key}:${t}`), true), confirmGate: async () => ({ action: 'approve' }), info() {}, warn() {}, error() {} }, () => itemStopReason(key));
    const port = (key: string) => stoppablePort<Pick<ApprovalPort, 'request'>>({ request: async () => ({ approved: true, how: 'asked' }) }, () => itemStopReason(key));
    stopItem('ABC-123', 'Stopped by you');
    try {
      assert.equal(await ui('ABC-123').confirm('commit?', '', 'Commit'), false);
      assert.deepEqual(await ui('ABC-123').confirmGate!('plan?', '', 'Approve', { action: 'plan' } as never), { action: 'decline' });
      assert.deepEqual(await port('ABC-123').request({ action: 'push', title: 'push?', detail: '', label: 'Push' } as never), { approved: false, how: 'refused' });
      assert.equal(await ui('ABC-124').confirm('commit?', '', 'Commit'), true);
      assert.equal((await port('ABC-124').request({ action: 'push', title: 'push?', detail: '', label: 'Push' } as never)).approved, true);
      assert.deepEqual(asked, ['ABC-124:commit?'], 'the stopped run asked nobody');
    } finally {
      clearItemStop('ABC-123');
    }
  } finally {
    rmSync(storage, { recursive: true, force: true });
  }
});
