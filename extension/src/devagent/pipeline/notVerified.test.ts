// "Could not check" is not verified and the run goes on; commit and push stay the person's own answer.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closedUnanswered, createApprovalPort, saidNo } from '../../autonomy/approvals.js';
import type { CommandRunner } from '../../wizard/ports.js';
import { FakeUi } from '../fakePorts.js';
import { GateRegistry, type GateAnswer } from './gates.js';
import { PipelineGit } from './gitOps.js';
import { hookKind } from './messages.js';
import { MemoryRunMemory, ticketHash } from './runMemory.js';
import { PipelineSession } from './session.js';

const KEY = 'ABC-123';
const BRANCH = 'feature/ABC-123-add-a-thing';
const TICKET = { id: KEY, title: 'Add a thing', description: 'Acceptance criteria:\nACC-1: There is a thing.', repo: 'acme/app', labels: [] };

interface Opts {
  commands?: object;
  verdict?: boolean;
  docs?: object;
  runner?: (command: string) => { code: number; output: string };
  memory?: MemoryRunMemory;
  write?: (n: number) => object | undefined;
  commit?: (n: number) => object;
  answers?: (title: string) => boolean;
  ticketDown?: boolean;
  secret?: boolean;
}

function rig(o: Opts = {}) {
  let dirty: string[] = [];
  let writes = 0;
  let commits = 0;
  const log: string[] = [];
  const asked: string[] = [];
  const traces: string[] = [];
  const ui = new FakeUi(true);
  const base = ui.confirm.bind(ui);
  ui.confirm = async (t: string, d: string, l: string, m?: { action?: string; guard?: string }) => {
    asked.push(t);
    const yes = await base(t, d, l, m);
    return o.answers ? o.answers(t) : yes;
  };
  const git = {
    currentBranch: async () => ({ kind: 'branch', name: BRANCH }), defaultBranch: async () => 'main', statusPaths: async () => [...dirty], filesChanged: async () => [...dirty],
    branchDiff: async () => '', blockedFiles: async () => [], pendingDiff: async () => (o.secret ? 'x' : ''),
    commit: async () => {
      commits++;
      const r = o.commit?.(commits) ?? { ok: true, sha: 'abc1234' };
      if ((r as { ok: boolean }).ok) (log.push('commit'), (dirty = []));
      return r;
    },
    localBranchExists: async () => true, remoteBranchExists: async () => true, fetchBranch: async () => ({ ok: true }), switchTo: async () => ({ ok: true }), createBranch: async () => ({ ok: true }),
    pullFastForward: async () => ({ ok: true }), diffStat: async () => '', remoteUrl: async () => 'origin-url', push: async () => (log.push('push'), { ok: true }),
    changeStat: async () => dirty.map((path) => ({ path, added: 1, removed: 0 })),
  };
  const session = new PipelineSession({
    engine: {
      run: async () => {
        writes++;
        const other = o.write?.(writes);
        if (other) return other;
        dirty = ['src/a.ts'];
        return { kind: 'applied', summary: 's', files: [{ path: 'src/a.ts', added: writes, removed: 0 }], uncommitted: ['src/a.ts'] };
      },
    },
    git,
    tickets: { getTicket: async () => { if (o.ticketDown) throw new Error('unreachable'); return TICKET; } },
    sidecar: { request: async (m: string) => m === 'adhoc/branchName' ? { branch: BRANCH } : m === 'review/scanSecrets' ? (o.secret ? { found: true, count: 1, labels: ['key'] } : { found: false, count: 0, labels: [] }) : m === 'devagent/validate' ? { status: 'validated', verdicts: [{ acc: 'ACC-1', met: o.verdict ?? true, reason: 'r' }] } : {} },
    storagePath: '<storage>', ui, settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }), trace: (l: string) => traces.push(l), root: '/repo',
    ...(o.memory ? { memory: o.memory } : {}),
    selfReview: { review: async () => ({ ok: true, verdict: 'pass', findings: [], criteria: [], model: 't' }) },
    checks: { runner: { run: async (c: string) => ({ timedOut: false, ms: 1, ...(o.runner?.(c) ?? { code: 0, output: 'ok' }) }) }, root: '/repo', commands: async () => o.commands ?? { test: 'npm test', source: 'p' }, checkout: () => ({ cwd: '/repo', addDirs: [] }) },
    ...(o.docs ? { docs: o.docs } : {}),
    publish: { cwd: '/repo', repo: async () => 'ghe.example.test/acme/app', settings: () => ({ prTitle: '{TICKET} {title}', allowWithoutAsking: false }), writeFile: async () => undefined, gh: { run: async (_c: string, a: string[]) => (a[1] === 'list' ? { code: 0, stdout: '[]', stderr: '' } : { code: 0, stdout: 'https://ghe.example.test/acme/app/pull/7\n', stderr: '' }) } },
  } as any);
  return { session, log, asked, traces, writes: () => writes, commits: () => commits, run: async (): Promise<any> => session.run({ ticketKey: KEY }) };
}

const LINT = { source: 'x', configured: true, lint: ['eslint .'], suites: [] };
const goOnAsked = (asked: string[]): boolean => asked.some((t) => t.includes('failing'));

test('a missing test command still lets the person push', async () => {
  const r = rig({ commands: { source: 'nothing' } });
  const out = await r.run();
  assert.equal(out.kind, 'delivered');
  assert.match(out.unverified, /no test command/);
  assert.deepEqual(r.log, ['commit', 'push']);
});

test('a checker that stays unmet ends in a question, and the person can go on, not verified', async () => {
  const r = rig({ verdict: false });
  const out = await r.run();
  assert.ok(goOnAsked(r.asked), r.asked.join('\n'));
  assert.equal(out.kind, 'delivered');
  assert.match(out.unverified, /validation check still fails/);
});

test('a writer that errors on a failing lint asks the person instead of ending', async () => {
  const r = rig({ commands: LINT, runner: () => ({ code: 1, output: 'lint error' }), write: (n) => (n > 1 ? { kind: 'error', message: 'network' } : undefined) });
  const out = await r.run();
  assert.ok(goOnAsked(r.asked), r.asked.join('\n'));
  assert.equal(out.kind, 'delivered');
});

test('a test that keeps failing: the person may go on, and the change says the test still fails; without a yes the run ends', async () => {
  const failing = { runner: () => ({ code: 1, output: 'FAIL src/a.spec.ts\n● thing' }) };
  const yes = rig(failing);
  const out = await yes.run();
  assert.ok(goOnAsked(yes.asked), yes.asked.join('\n'));
  assert.equal(out.kind, 'delivered');
  assert.match(out.unverified, /the tests check still fails \(you chose to go on/);
  const no = rig({ ...failing, answers: (t) => !goOnAsked([t]) });
  assert.notEqual((await no.run()).kind, 'delivered');
  assert.ok(!no.log.includes('push'), no.asked.join('\n'));
});

const docsDeps = { layout: async () => ({ kind: 'jobs', dir: 'docs' }), readText: async (p: string) => (/a\.ts$/.test(p) ? 'export const a = 1;' : undefined), writeFile: async () => undefined, removeFile: async () => undefined };

test('docs the model could not write do not stop the change; it is marked and the push stays the person\'s', async () => {
  const r = rig({ docs: { ...docsDeps, generateEach: async () => ({ kind: 'error', message: 'model unreachable' }) } });
  const out = await r.run();
  assert.equal(out.kind, 'delivered', out.reason);
  assert.match(out.unverified, /documentation not updated/);
});

test('a secret in the generated docs still stops the run', async () => {
  const r = rig({ secret: true, docs: { ...docsDeps, generateEach: async (i: { files: string[] }) => ({ kind: 'done', modelCalls: 1, docs: i.files.map((file) => ({ file, markdown: '# d' })) }) } });
  const out = await r.run();
  assert.equal(out.kind, 'uncommitted');
  assert.deepEqual(r.log, []);
});

const memoOf = async (developed?: boolean): Promise<MemoryRunMemory> => {
  const m = new MemoryRunMemory();
  await m.write(KEY, { ticket: ticketHash(TICKET), text: TICKET, research: '', ...(developed === undefined ? {} : { developed }) });
  return m;
};

test('Development is recorded as unfinished when the writer fails and finished when it applies', async () => {
  const bad = new MemoryRunMemory();
  await rig({ memory: bad, write: () => ({ kind: 'error', message: 'network' }) }).run();
  assert.equal((await bad.read(KEY))?.developed, false);
  const good = new MemoryRunMemory();
  await rig({ memory: good, commit: () => ({ ok: false, message: 'lint failed' }), answers: (t) => !/commit/i.test(t) }).run();
  assert.equal((await good.read(KEY))?.developed, true);
});

test('a ticket that cannot be read is taken from the run memory', async () => {
  const r = rig({ ticketDown: true, memory: await memoOf() });
  assert.equal((await r.run()).kind, 'delivered');
  const none = rig({ ticketDown: true, memory: new MemoryRunMemory() });
  assert.equal((await none.run()).kind, 'refused');
});

test('a commit stopped at the time limit is a timeout, not a code failure: the person is asked and no writer round is spent', async () => {
  const runner: CommandRunner = { run: async (_c, a) => (a[0] === 'commit' ? { code: 124, stdout: '', stderr: 'git did not finish within 300 s and was stopped' } : { code: 0, stdout: '', stderr: '' }) };
  const done = await new PipelineGit(runner, '/repo').commit('ABC-123 x');
  assert.equal(done.ok === false && done.timedOut, true);
  assert.equal(hookKind(done.ok ? '' : done.message), 'timeout');
  const r = rig({ commit: (n) => (n === 1 ? { ok: false, timedOut: true, message: 'slow hook' } : { ok: true, sha: 'abc1234' }) });
  const out = await r.run();
  const clean = rig();
  await clean.run();
  assert.equal(r.writes(), clean.writes(), 'no writer round for the hook');
  assert.equal(r.commits(), 2);
  assert.equal(out.kind, 'delivered');
});

test('a popup closed with Esc is no answer: the gate says so and the run waits for one', async () => {
  const port = createApprovalPort({ ask: async () => false, autonomous: () => false, allowPushAndPr: () => false, gates: new GateRegistry(), closedIsNoAnswer: true });
  const ui = port.ui({ confirm: async () => false });
  const a: GateAnswer = await ui.confirmGate('t', 'd', 'l', { action: 'validate', subject: KEY, gate: { runId: 'r', step: 'validation', repos: [] } });
  assert.equal(closedUnanswered(a), true);
  const r = rig();
  (r.session as any).deps.ui.confirmGate = async (t: string) => (/approve the plan/.test(t) ? { action: 'decline', dismissed: true } : { action: 'approve' });
  const out = await r.run();
  assert.equal(out.kind, 'uncommitted');
  assert.doesNotMatch(out.reason, /You declined/);
});

test('the push question closed with Esc is still waiting; a real No is a decline', () => {
  assert.equal(saidNo({ action: 'decline', dismissed: true } as GateAnswer, 'push'), 'Waiting for your answer: the push question was closed.');
  assert.equal(saidNo({ action: 'decline' }, 'push'), 'You declined the push.');
});

test('a run replaced while the merge question is open does not carry on', async () => {
  const gates = { replacedReason: () => 'a new run', closeRun: () => 0 };
  const r = rig({ answers: () => false });
  (r.session as any).deps.gates = gates;
  const git = { defaultBranch: async () => 'main', commitsAhead: async () => 2, mergeConflicts: async () => [], mergeIn: async () => ({ ok: true }) };
  await assert.rejects((r.session as any).syncWithBase({ git, others: new Map(), runId: 'r' }, KEY), /a new run/);
});
