// B7a M2: the production ports of the chat-job push. The consent card is a gate on the REAL registry (its buttons carry runId + gateId, the same path the
// cockpit's answer buttons use); Self mode is given the ONE review input builder's result; the tool's two actions guard and push through real git.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GateRegistry } from '../devagent/pipeline/gates.js';
import type { SelfReviewInput, SelfReviewPort } from '../devagent/pipeline/selfReview.js';
import { MemoryLedgerStore, WorkLedger } from '../cockpit/ledger.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { createChatPushPorts, createChatPushTool, describeChatPush, docsGapAt, noteReply, type ChatJobLedger, type ChatPushHostDeps } from './chatPushHost.js';
import { JOB_PLAN_TTL_MS, JobPlans } from './jobPlans.js';
import { renderReviewInput } from '../review/input.js';

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const fwd = (p: string): string => p.replace(/\\/g, '/');

function world(): { root: string; main: string; wt: string; origin: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'jobs-b7a-host-'));
  const origin = join(root, 'origin.git');
  const main = join(root, 'app');
  const wt = join(root, 'app-wt');
  mkdirSync(main);
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(main, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.email', 'dev@example.invalid'], ['user.name', 'Dev'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']] as const) git(main, 'config', k, v);
  mkdirSync(join(main, 'src'));
  writeFileSync(join(main, 'src', 'a.ts'), 'export const a = 1;\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'remote', 'add', 'origin', fwd(origin));
  git(main, 'push', '-q', 'origin', 'main');
  git(main, 'remote', 'set-head', 'origin', 'main');
  git(main, 'worktree', 'add', '-q', '-b', 'feature/x', wt);
  git(wt, 'push', '-q', 'origin', 'feature/x');
  return { root, main, wt, origin, done: () => rmSync(root, { recursive: true, force: true }) };
}

function deps(over: Partial<ChatPushHostDeps> = {}, registry = new GateRegistry()): ChatPushHostDeps & { registry: () => GateRegistry; seen: SelfReviewInput[]; told: string[] } {
  const seen: SelfReviewInput[] = [];
  const told: string[] = [];
  const review: SelfReviewPort = {
    async review(input) {
      seen.push(input);
      return { ok: true, verdict: 'pass', findings: [], criteria: [] };
    },
  };
  return { runner: new NodeCommandRunner(), registry: () => registry, scan: async () => false, selfReview: () => review, protectedBranches: () => [], autoPush: () => false, rounds: () => undefined, needsYou: (_k, t) => void told.push(t), trace: () => {}, seen, told, ...over };
}

test('M2 host: the consent card is a gate on the registry, filed under the key; the cockpit\'s answer path pushes', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    writeFileSync(join(w.wt, 'src', 'a.ts'), 'export const a = 2;\n');
    git(w.wt, 'add', '-A');
    git(w.wt, 'commit', '-q', '-m', 'change');
    const registry = new GateRegistry();
    const d = deps({}, registry);
    const run = createChatPushTool(d);
    const pending = run({ worktree: w.wt, action: 'send', key: 'ABC-1' });
    // the gate opens after the gates before it ran
    for (let i = 0; i < 400 && registry.pending().length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    const [gate] = registry.pending();
    assert.ok(gate, 'a gate is pending');
    assert.equal(gate!.step, 'push');
    assert.equal(gate!.key, 'ABC-1');
    assert.match(gate!.title, /Push feature\/x/);
    assert.match(gate!.message, /Self-Review: no blocking problem/);
    assert.equal(d.told.length, 1, 'the person is told once');
    const before = git(w.origin, 'rev-parse', 'refs/heads/feature/x');
    assert.equal(registry.answer(gate!.runId, gate!.gateId, { action: 'approve' }, 'the cockpit').ok, true);
    const text = await pending;
    assert.match(text, /^Pushed feature\/x/);
    assert.notEqual(git(w.origin, 'rev-parse', 'refs/heads/feature/x'), before);
    // Self mode was given the ONE builder's input (the changed file whole), and a way to widen it
    assert.equal(d.seen.length, 1);
    assert.ok(d.seen[0]!.built, 'built input present');
    assert.ok(d.seen[0]!.built!.given.includes('src/a.ts'));
    assert.equal(typeof d.seen[0]!.rebuild, 'function');
  } finally {
    w.done();
  }
});

test('M2 host: a declined card pushes nothing; with no reviewer the push stops at Needs you', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    writeFileSync(join(w.wt, 'src', 'a.ts'), 'export const a = 2;\n');
    git(w.wt, 'add', '-A');
    git(w.wt, 'commit', '-q', '-m', 'change');
    const before = git(w.origin, 'rev-parse', 'refs/heads/feature/x');
    const registry = new GateRegistry();
    registry.subscribe({ onOpen: (g) => queueMicrotask(() => void registry.answer(g.runId, g.gateId, { action: 'decline' }, 'the cockpit')) });
    const declined = await createChatPushTool(deps({}, registry))({ worktree: w.wt, action: 'send' });
    assert.match(declined, /declined/);
    const none = await createChatPushTool(deps({ selfReview: () => undefined }))({ worktree: w.wt, action: 'send' });
    assert.match(none, /Not pushed \(self-review\).*Needs you/);
    assert.equal(git(w.origin, 'rev-parse', 'refs/heads/feature/x'), before);
  } finally {
    w.done();
  }
});

test('M2 host: the guard action disables the push URL in the worktree only', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    const run = createChatPushTool(deps());
    assert.match(await run({ worktree: w.wt, action: 'guard' }), /now disabled/);
    assert.match(await run({ worktree: w.wt, action: 'guard' }), /already disabled/);
    assert.match(await run({ worktree: w.main, action: 'guard' }), /Not guarded.*main checkout/);
    assert.notEqual(spawnSync('git', ['push', 'origin', 'HEAD:refs/heads/plain'], { cwd: w.wt }).status, 0);
  } finally {
    w.done();
  }
});

test('M2 host: docsGapAt is empty for a repository with no documentation structure, and names a source whose mirrored document the change leaves alone', { timeout: 60_000 }, async () => {
  const w = world();
  try {
    assert.deepEqual(await docsGapAt(w.wt, [{ path: 'src/a.ts', deleted: false }]), []);
    mkdirSync(join(w.wt, 'docs'), { recursive: true });
    for (const n of ['a', 'b', 'c']) {
      writeFileSync(join(w.wt, 'src', `${n}.ts`), `export const ${n} = 1;\n`);
      writeFileSync(join(w.wt, 'docs', `${n}.md`), `# ${n}\n`);
    }
    assert.deepEqual(await docsGapAt(w.wt, [{ path: 'src/a.ts', deleted: false }]), ['src/a.ts'], 'the source changed, its document did not');
    assert.deepEqual(await docsGapAt(w.wt, [{ path: 'src/a.ts', deleted: false }, { path: 'docs/a.md', deleted: false }]), []);
  } finally {
    w.done();
  }
});

test('M2 host: every outcome has a sentence that names the next step', async () => {
  assert.match(describeChatPush({ status: 'pushed', branch: 'b', sha: 'abc', auto: false }), /after the person said yes/);
  assert.match(describeChatPush({ status: 'pushed', branch: 'b', sha: 'abc', auto: true }), /without a card/);
  assert.match(describeChatPush({ status: 'refused', gate: 'docs', message: 'x' }), /^Not pushed \(docs\)/);
  assert.match(describeChatPush({ status: 'needs-you', gate: 'self-review', message: 'y' }), /^Not pushed \(self-review\)/);
  assert.equal(describeChatPush({ status: 'declined', message: 'no' }), 'no');
  const none = await createChatPushPorts(deps({ selfReview: () => undefined })).review!({ key: 'k', worktree: '.', branch: 'b', diff: '', files: [] });
  assert.equal(none.ok, false, 'no reviewer in this window: the review fails closed');
});

test('B8a M3: the chat push\'s Self mode is given the ticket\'s approved plan from run storage when there is one, and none when there is not', { timeout: 30_000 }, async () => {
  const d = deps({ plan: async (key) => (key === 'SHOP-1' ? 'THE APPROVED PLAN' : undefined) });
  const ports = createChatPushPorts(d);
  await ports.review!({ key: 'SHOP-1', worktree: '.', branch: 'b', diff: '', files: [] });
  await ports.review!({ key: 'OTHER-2', worktree: '.', branch: 'b', diff: '', files: [] });
  assert.deepEqual(d.seen.map((s) => s.plan), ['THE APPROVED PLAN', ''], 'no plan is an empty plan, as before');
});

test('S2: the chat push\'s Self mode is given the cockpit Criteria source (the one assembly); with no service list it falls to the ticket text, and invents none', { timeout: 30_000 }, async () => {
  const d = deps({
    criteria: async (key) => ({ lines: key === 'SHOP-1' ? ['Shows the cart total', 'Empty cart says so'] : [] }),
    ticket: async (key) => (key === 'TXT-3' ? { title: 'Cart', description: 'Acceptance Criteria:\n- Total is shown\n- Empty cart says so' } : undefined),
  });
  const ports = createChatPushPorts(d);
  for (const key of ['SHOP-1', 'TXT-3', 'NONE-4']) await ports.review!({ key, worktree: '.', branch: 'b', diff: '', files: [] });
  assert.deepEqual(d.seen[0]!.criteria, ['Shows the cart total', 'Empty cart says so'], 'the service list, as the Criteria tab shows it');
  assert.ok(d.seen[1]!.criteria.length > 0, 'no service list: the ticket text rungs');
  assert.deepEqual(d.seen[2]!.criteria, [], 'a ticket that wrote none gets none invented');
  const none = deps();
  await createChatPushPorts(none).review!({ key: 'SHOP-1', worktree: '.', branch: 'b', diff: '', files: [] });
  assert.deepEqual(none.seen[0]!.criteria, [], 'no criteria service wired: as before');
});

// Each stage the push reaches is ONE call of the ledger's one method; a ledger that throws never fails the push.
type Call = [string, string, string];
function fakeLedger(throwing = false): { ledger: () => ChatJobLedger; calls: Call[]; matches: unknown[] } {
  const calls: Call[] = [];
  const matches: unknown[] = [];
  return {
    calls,
    matches,
    ledger: () => ({
      noteChatJobStep(match, step, status, line) {
        calls.push([step, status, line]);
        matches.push(match);
        if (throwing) throw new Error('ledger broke');
        return true;
      },
    }),
  };
}

test('M4b host: a push calls the ledger once per stage: checks, commit, push (running, then done), with the ticket key and the real remote', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    writeFileSync(join(w.wt, 'src', 'a.ts'), 'export const a = 2;\n');
    git(w.wt, 'add', '-A');
    git(w.wt, 'commit', '-q', '-m', 'change');
    const registry = new GateRegistry();
    registry.subscribe({ onOpen: (g) => queueMicrotask(() => void registry.answer(g.runId, g.gateId, { action: 'approve' }, 'the cockpit')) });
    const f = fakeLedger();
    const text = await createChatPushTool(deps({ ledger: f.ledger }, registry))({ worktree: w.wt, action: 'send', key: 'ABC-1' });
    assert.match(text, /^Pushed feature\/x/);
    assert.deepEqual(f.calls.map((c) => `${c[0]}|${c[1]}`), ['checks|done', 'checks|done', 'commit|done', 'push|running', 'push|done'], 'the floor row, then each stage once, in order');
    assert.equal(f.calls[0]![2], 'the branch can be pushed: not the default or a protected branch, the worktree guarded');
    assert.match(f.calls[2]![2], /^1 commit on feature\/x: [0-9a-f]+ change$/);
    assert.ok(f.matches.every((m) => (m as { key?: string }).key === 'ABC-1' && /origin\.git$/.test((m as { remote?: string }).remote ?? '')), 'every call carries the key and where the remote really points');
  } finally {
    w.done();
  }
});

test('M4b host: a refusal is one failed row on its chip (dirty = Commit, a secret = Checks), the guard is one Plan row, and a throwing ledger never fails the push', { timeout: 120_000 }, async () => {
  const w = world();
  try {
    writeFileSync(join(w.wt, 'src', 'a.ts'), 'export const a = 2;\n');
    const dirty = fakeLedger();
    assert.match(await createChatPushTool(deps({ ledger: dirty.ledger }))({ worktree: w.wt, action: 'send' }), /^Not pushed \(dirty\)/);
    assert.deepEqual(dirty.calls.map((c) => `${c[0]}|${c[1]}`), ['checks|done', 'commit|failed']);
    git(w.wt, 'add', '-A');
    git(w.wt, 'commit', '-q', '-m', 'change');
    const secret = fakeLedger();
    assert.match(await createChatPushTool(deps({ ledger: secret.ledger, scan: async () => true }))({ worktree: w.wt, action: 'send' }), /^Not pushed \(secret\)/);
    assert.deepEqual(secret.calls.map((c) => `${c[0]}|${c[1]}`), ['checks|done', 'checks|failed']);
    const guard = fakeLedger();
    await createChatPushTool(deps({ ledger: guard.ledger }))({ worktree: w.wt, action: 'guard' });
    // Making the worktree ready starts the job (Plan); it is no check
    assert.deepEqual(guard.calls.map((c) => `${c[0]}|${c[1]}`), ['plan|done']);
    const broken = fakeLedger(true);
    const registry = new GateRegistry();
    registry.subscribe({ onOpen: (g) => queueMicrotask(() => void registry.answer(g.runId, g.gateId, { action: 'approve' }, 'the cockpit')) });
    assert.match(await createChatPushTool(deps({ ledger: broken.ledger }, registry))({ worktree: w.wt, action: 'send' }), /^Pushed feature\/x/, 'a ledger error is traced, not thrown');
    assert.equal(broken.calls.length, 5, 'it was still called once per stage');
  } finally {
    w.done();
  }
});

test('M4b host: resolveThreads writes ONE Reply row per call from its result', () => {
  const f = fakeLedger();
  const d = { ledger: f.ledger, trace: () => {} };
  const replies = [1, 2, 3, 4].map((n) => ({ threadId: `PRRT_${n}` }));
  noteReply(d, { repo: 'org/app', number: 7, replies }, 'PRRT_1: resolved.\nPRRT_2: resolved.\nPRRT_3: resolved.\nPRRT_4: left open, the reply asks a question.');
  assert.deepEqual(f.calls, [['reply', 'done', 'resolved 3 of 4 threads']]);
  assert.deepEqual(f.matches, [{ repo: 'org/app', number: 7 }]);
  noteReply(d, { repo: 'org/app', number: 7, replies }, 'Not resolved: the threads of org/app#7 could not be read, so none was touched.');
  assert.deepEqual(f.calls.map((c) => `${c[0]}|${c[1]}`), ['reply|done', 'reply|failed']);
  noteReply({ trace: () => {} }, { repo: 'org/app', number: 7, replies }, 'PRRT_1: resolved.');
  noteReply({ ledger: () => undefined, trace: () => {} }, { repo: 'org/app', number: 7, replies }, 'PRRT_1: resolved.');
  assert.equal(f.calls.length, 2, 'no ledger in the window: nothing written, nothing thrown');
});

// The REAL order: checks, commit, push, the push puts a new head on the PR (the cockpit's poll ends the record), THEN jobs_resolveThreads.
// The ledger is the real WorkLedger, so the record really leaves "running" before the reply.
test('M4b-fix host: checks, commit, push, the record ends on the new head, then the Reply row still lands on that record, exactly once', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    const repo = fwd(w.origin).replace(/\.git$/, '').split('/').slice(-2).join('/');
    const ledger = new WorkLedger(new MemoryLedgerStore());
    const id = ledger.dispatch('address', { repo, number: 7 }, 'Address', { head: 'old', branch: 'feature/x' });
    const other = ledger.dispatch('address', { repo, number: 8 }, 'Other', { head: 'o', branch: 'feature/y' });
    writeFileSync(join(w.wt, 'src', 'a.ts'), 'export const a = 2;\n');
    git(w.wt, 'add', '-A');
    git(w.wt, 'commit', '-q', '-m', 'change');
    const registry = new GateRegistry();
    registry.subscribe({ onOpen: (g) => queueMicrotask(() => void registry.answer(g.runId, g.gateId, { action: 'approve' }, 'the cockpit')) });
    const d = deps({ ledger: () => ledger }, registry);
    const tool = createChatPushTool(d);
    // No plan recorded, nothing is addressed or pushed
    assert.match(await tool({ worktree: w.wt, action: 'send' }), /^Not pushed: this job has no plan recorded/);
    assert.match(await tool({ worktree: w.wt, action: 'addressed', item: 1 }), /^Not recorded: record your plan first/);
    assert.match(await tool({ worktree: w.wt, action: 'plan', items: [{ item: 'a should be 2', how: 'set it in src/a.ts', files: ['src/a.ts'], verify: 'the unit test' }] }), /^Not recorded: Item 1 says no "intent"/, 'a comment is not carried out before it was weighed');
    const plan = (o: object) => tool({ worktree: w.wt, action: 'plan', items: [{ item: 'a should be 2', how: 'set it in src/a.ts', files: ['src/a.ts'], verify: 'the unit test', ...o }] });
    assert.match(await plan({ intent: 'fix' }), /needs "because" [\s\S]* and "looked"/);
    assert.match(await plan({ intent: 'fix', because: 'the caller reads 2', looked: ['src/nowhere.ts:4'] }), /not in the worktree \(item 1: src\/nowhere\.ts:4\)/);
    assert.match(await plan({ intent: 'fix', because: 'the caller reads 2', looked: ['../x'] }), /not in the worktree/);
    assert.match(await plan({ intent: 'reply', because: 'the caller reads 1', looked: ['src/a.ts:1'] }), /none needs a change\. Commit and send nothing/);
    assert.match(await tool({ worktree: w.wt, action: 'send' }), /^Not pushed: by your plan no comment needs a change/);
    assert.match(await plan({ intent: 'fix', because: 'the caller reads 2', looked: ['src/a.ts:1'] }), /^Recorded your plan: 1 item/);
    assert.match(await tool({ worktree: w.wt, action: 'addressed', item: 1, summary: 'a is 2 now' }), /^Recorded item 1 as addressed \(src\/a\.ts \+1 -1\)/);
    assert.match(await tool({ worktree: w.wt, action: 'send' }), /^Pushed feature\/x/);
    // The poll sees the new head: the record leaves running (the cockpit behaviour that must stay).
    for (const over of ledger.chatRunsOver([{ repo, number: 7, headSha: 'new' }, { repo, number: 8, headSha: 'o' }])) ledger.finishDispatch(over.id, over.why, true);
    assert.equal(ledger.get(id)!.status, 'done', 'the push ended the record before the reply');
    assert.equal(ledger.get(other)!.status, 'running');
    noteReply(d, { repo, number: 7, replies: [{ threadId: 'T1' }, { threadId: 'T2' }] }, 'T1: resolved.\nT2: resolved.');
    const rows = (rid: string, step: string) => ledger.get(rid)!.progress?.find((p) => p.step === step)?.phases ?? [];
    assert.deepEqual(rows(id, 'chat-reply').map((p) => `${p.status}|${p.label}`), ['done|resolved 2 of 2 threads'], 'exactly one Reply row');
    assert.deepEqual(rows(id, 'chat-push').map((p) => p.status), ['done'], 'the push row was written while it ran (the running row replaced)');
    assert.deepEqual(rows(id, 'chat-plan').map((p) => `${p.status}|${p.label}`), ['done|a should be 2']);
    assert.deepEqual(rows(id, 'chat-address').map((p) => `${p.status}|${p.label}|${p.detail ?? ''}`), ['done|Address the approved items|', 'done|a should be 2|1 file: src/a.ts +1 −1\na is 2 now']);
    assert.equal(ledger.get(id)!.status, 'done', 'the reply does not bring it back to running');
    assert.deepEqual(ledger.get(other)!.progress, undefined, 'the other job on the repo got no rows');
    // A reply for a pull request with no record at all writes nothing and does not throw.
    noteReply(d, { repo, number: 99, replies: [] }, 'x');
    assert.equal(rows(id, 'chat-reply').length, 1);
  } finally {
    w.done();
  }
});

test('The reviewer\'s own input (built) carries the job\'s approved plan first, the decisions, and what is already pushed in its own section', { timeout: 30_000 }, async () => {
  const d = deps({ plan: async () => 'OLD PIPELINE PLAN: review setup-e2e and build-ipa', jobPlan: async (k) => (k === 'SHOP-1' ? 'Add the OpenSSL step to the bump workflow' : undefined) });
  await createChatPushPorts(d).review!({ key: 'SHOP-1', worktree: '.', branch: 'b', diff: '', files: [], decisions: ['The bump workflow is in scope'], earlier: 'diff --git a/setup-e2e b/setup-e2e' });
  const built = d.seen[0]!.built!;
  assert.match(built.plan ?? '', /^## Decisions[\s\S]*The bump workflow is in scope[\s\S]*## The plan the person approved for this job[\s\S]*Add the OpenSSL step[\s\S]*## The ticket's earlier pipeline plan \(background[\s\S]*OLD PIPELINE PLAN/);
  assert.equal(built.earlier, 'diff --git a/setup-e2e b/setup-e2e');
  const text = renderReviewInput(built);
  assert.match(text, /Already on this branch \(pushed earlier, NOT part of this change[^\n]*\n```diff\ndiff --git a\/setup-e2e/);
  assert.equal(d.seen[0]!.plan, built.plan, 'the legacy path reads the same plan');
  const plain = deps({ plan: async () => 'ONLY PLAN' });
  await createChatPushPorts(plain).review!({ key: 'SHOP-2', worktree: '.', branch: 'b', diff: '', files: [] });
  assert.equal(plain.seen[0]!.built!.plan, 'ONLY PLAN', 'no job plan, no decisions: the pipeline plan, as before');
});

test('The approved job plan is kept on disk per ticket; an empty one (taken over in the chat) clears it; a stale one is not read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-jobplans-'));
  let t = 1_000;
  const s = new JobPlans(dir, () => t);
  await s.set('abc-1', ' Fix it ');
  assert.equal(await s.get('ABC-1'), 'Fix it');
  t += JOB_PLAN_TTL_MS;
  assert.equal(await s.get('ABC-1'), undefined);
  await s.set('ABC-1', 'Again');
  await s.set('ABC-1', '');
  assert.equal(await s.get('ABC-1'), undefined);
  rmSync(dir, { recursive: true, force: true });
});

test('J.O.B.S runs the saved lint and suites itself before a push: none run, a failure, or a change since, and nothing is pushed', { timeout: 120_000 }, async () => {
  const w = world();
  try {
    writeFileSync(join(w.wt, 'package.json'), JSON.stringify({ scripts: { lint: 'eslint .', test: 'jest' } }));
    writeFileSync(join(w.wt, 'src', 'a.ts'), 'export const a = 2;\n');
    git(w.wt, 'add', '-A');
    git(w.wt, 'commit', '-q', '-m', 'change');
    let lintCode = 1;
    const ran: string[] = [];
    const checkRunner = { run: async (c: string) => (ran.push(c), { code: c.startsWith('npm run lint') ? lintCode : 0, output: c.startsWith('npm run lint') && lintCode ? 'src/a.ts\n  1:1  error  no-var' : 'Tests: 3 passed', timedOut: false, ms: 1 }) };
    const registry = new GateRegistry();
    registry.subscribe({ onOpen: (g) => queueMicrotask(() => void registry.answer(g.runId, g.gateId, { action: 'approve' }, 'the cockpit')) });
    const rows: string[] = [];
    const ledger = { noteChatJobStep: (_m: unknown, step: string, status: string, line: string) => (rows.push(`${step}|${status}|${line}`), true) };
    const d = deps({ repoChecks: async () => ({ lint: ['npm run lint'], tests: [{ kind: 'unit', command: 'npm test' }] }), checkRunner, ledger: () => ledger as never }, registry);
    const tool = createChatPushTool(d);
    assert.match(await tool({ worktree: w.wt, action: 'send' }), /^Not pushed: J\.O\.B\.S has not run the repository's checks/);
    assert.match(await tool({ worktree: w.wt, action: 'check' }), /did not all pass:\nlint `npm run lint`: FAILED\nsrc\/a\.ts/);
    assert.ok(rows.some((r) => /^checks\|failed\|lint `npm run lint`: failed \(exit 1\)$/.test(r)));
    assert.match(await tool({ worktree: w.wt, action: 'send' }), /^Not pushed: the repository's checks did not pass/);
    lintCode = 0;
    assert.match(await tool({ worktree: w.wt, action: 'check' }), /they passed:\nlint `npm run lint`: passed\nunit `npm test`: passed/);
    writeFileSync(join(w.wt, 'src', 'a.ts'), 'export const a = 3;\n');
    git(w.wt, 'commit', '-qam', 'more');
    assert.match(await tool({ worktree: w.wt, action: 'send' }), /^Not pushed: the change moved on since J\.O\.B\.S last ran the checks/);
    // (review) checked before the commit, with a new file: committing exactly that is no change since
    writeFileSync(join(w.wt, 'src', 'b.ts'), 'export const b = 1;\n');
    await tool({ worktree: w.wt, action: 'check' });
    git(w.wt, 'add', '-A');
    git(w.wt, 'commit', '-qm', 'with b');
    assert.match(await tool({ worktree: w.wt, action: 'send' }), /^Pushed /);
    assert.deepEqual(ran, ['npm run lint', 'npm test', 'npm run lint', 'npm test', 'npm run lint', 'npm test']);
    assert.equal(git(w.wt, 'status', '--porcelain').trim(), '', "the check's temporary index never touched the worktree's own");
  } finally {
    w.done();
  }
});

// The worktree made ready is a Plan row, never a plan; and a check's failing lint is not "redone" by the suite that passed after it
test('The guard row is no plan (addressed and send stay refused), and a failure within one check stays failed', async () => {
  const { WorkLedger: L, MemoryLedgerStore: S } = await import('../cockpit/ledger.js');
  const l = new L(new S());
  const id = l.dispatch('address', { repo: 'org/app', number: 7 }, 'Address', { head: 'h', branch: 'feature/x' });
  const m = { repo: 'org/app', number: 7 };
  l.noteChatJobStep(m, 'plan', 'done', 'Worktree ready: the plain git push is disabled there');
  assert.equal(l.chatJobPlanned(m), 0, 'no plan recorded yet');
  l.chatJobPlan(m, [{ item: 'a', how: 'b' }, { item: 'c', how: 'd' }]);
  assert.equal(l.chatJobPlanned(m), 2);
  assert.deepEqual(l.get(id)!.progress!.find((p) => p.step === 'chat-plan')!.phases.map((p) => p.label), ['Worktree ready: the plain git push is disabled there', 'a', 'c'], 'the plan keeps the worktree row');
  l.noteChatJobStep(m, 'checks', 'running', 'J.O.B.S runs `npm run lint`, `npm test`');
  l.noteChatJobStep(m, 'checks', 'failed', 'lint failed', undefined, true);
  l.noteChatJobStep(m, 'checks', 'done', 'unit passed', undefined, true);
  assert.deepEqual(l.get(id)!.progress!.find((p) => p.step === 'chat-checks')!.phases.map((p) => p.status), ['failed', 'done']);
  const { chatJobBarOf } = await import('../cockpit/focus.js');
  assert.equal(chatJobBarOf(l.get(id)!).find((b) => b.name === 'Checks')!.state, 'failed', 'an unresolved failure keeps the chip failed');
  l.noteChatJobStep(m, 'checks', 'running', 'J.O.B.S runs them again');
  l.noteChatJobStep(m, 'checks', 'done', 'lint passed', undefined, true);
  assert.deepEqual(l.get(id)!.progress!.find((p) => p.step === 'chat-checks')!.phases.map((p) => p.status), ['redone', 'done', 'done'], 'a new run redoes the old failure');
});

test('decisions recorded at the same moment are all kept, and a file that cannot be read is put aside, not written over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-decided-'));
  const file = join(dir, 'decisions.json');
  const port = () => createChatPushPorts(deps({ decisionsFile: file })).decisions!;
  await Promise.all(['one', 'two', 'three'].map((x) => port().add('abc-1', x)));
  assert.deepEqual((await port().read('ABC-1')).sort(), ['one', 'three', 'two']);
  writeFileSync(file, '{ "ABC-1": [');
  await port().add('ABC-1', 'four');
  assert.deepEqual(await port().read('ABC-1'), ['four']);
  assert.equal(readdirSync(dir).filter((f) => f.includes('.corrupt-')).length, 1);
  rmSync(dir, { recursive: true, force: true });
});
