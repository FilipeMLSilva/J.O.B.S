// J.O.B.S pushes a chat job's work, after the gates. REAL git (temp repos, a bare origin, a linked worktree guarded by chatWorktree.ts); the model,
// the secret scan, the docs structure and the consent card are fakes. What is proved: every gate refuses on its own (the test-weakening check, the docs, the
// secret scan, Self mode with its stops to Needs you, the floor); the push happens only after the yes and from the REAL address; autonomy skips the card only
// through `skip.commitPush` and never when a test is weakened; a force push is impossible; the person's own checkout is never touched.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { GateAnswer } from '../devagent/pipeline/gates.js';
import type { SelfReviewFinding, SelfReviewResult } from '../devagent/pipeline/selfReview.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { chatPushArgs, newChatPushState, pushChatJob, type ChatPushPorts, type ConsentCard } from './chatPush.js';
import { guardWorktreePush } from './chatWorktree.js';
import { withDecisions } from './chatPushHost.js';

const git = (cwd: string, ...args: string[]): { code: number; out: string; err: string } => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout.trim(), err: r.stderr.trim() };
};
const ok = (cwd: string, ...args: string[]): string => {
  const r = git(cwd, ...args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.err}`);
  return r.out;
};
const fwd = (p: string): string => p.replace(/\\/g, '/');
const runner = new NodeCommandRunner();

interface World {
  root: string;
  main: string;
  wt: string;
  origin: string;
  done: () => void;
}

/** main on `main`, a pushed branch `feature/x` already on the remote, and a linked worktree on it. */
function world(): World {
  const root = mkdtempSync(join(tmpdir(), 'jobs-b7a-push-'));
  const origin = join(root, 'origin.git');
  const main = join(root, 'app');
  const wt = join(root, 'app-wt');
  mkdirSync(main);
  ok(root, 'init', '-q', '--bare', '-b', 'main', origin);
  ok(main, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.email', 'dev@example.invalid'], ['user.name', 'Dev'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']] as const) ok(main, 'config', k, v);
  mkdirSync(join(main, 'src'));
  writeFileSync(join(main, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(main, 'src', 'a.test.ts'), "import { test } from 'node:test';\ntest('a', () => {\n  expect(1).toBe(1);\n});\n");
  ok(main, 'add', '-A');
  ok(main, 'commit', '-q', '-m', 'init');
  ok(main, 'remote', 'add', 'origin', fwd(origin));
  ok(main, 'push', '-q', 'origin', 'main');
  ok(main, 'remote', 'set-head', 'origin', 'main');
  ok(main, 'worktree', 'add', '-q', '-b', 'feature/x', wt);
  ok(wt, 'push', '-q', 'origin', 'feature/x');
  return { root, main, wt, origin, done: () => rmSync(root, { recursive: true, force: true }) };
}

const commitIn = (dir: string, file: string, content: string, msg = 'change'): void => {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), content);
  ok(dir, 'add', '-A');
  ok(dir, 'commit', '-q', '-m', msg);
};
const remoteSha = (w: World, branch: string): string => git(w.origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).out;

interface Fakes {
  ports: ChatPushPorts;
  cards: ConsentCard[];
  reviews: number;
  scans: string[];
  answer: GateAnswer;
  review: SelfReviewResult;
  docsGap: string[];
  secret: boolean;
  auto: boolean;
}

const PASS: SelfReviewResult = { ok: true, verdict: 'pass', findings: [], criteria: [] };
const blocker = (problem: string, file = 'src/a.ts', line = 1): SelfReviewFinding => ({ severity: 'blocking', file, line, problem, fix: 'handle it' });

function fakes(over: Partial<Fakes> = {}): Fakes {
  const f: Fakes = { ports: undefined as unknown as ChatPushPorts, cards: [], reviews: 0, scans: [], answer: { action: 'approve' }, review: PASS, docsGap: [], secret: false, auto: false, ...over };
  f.ports = {
    runner,
    state: newChatPushState(),
    review: async () => {
      f.reviews++;
      return f.review;
    },
    docsGap: async () => f.docsGap,
    scan: async (text) => {
      f.scans.push(text);
      return f.secret;
    },
    autoPush: () => f.auto,
    consent: async (card) => {
      f.cards.push(card);
      return f.answer;
    },
    trace: () => {},
  };
  return f;
}

const push = (w: World, f: Fakes, extra: { key?: string; caution?: string } = {}) => pushChatJob(f.ports, { worktree: w.wt, ...extra });

test('M2: a clean change passes every gate, asks once, and only the yes pushes it from the REAL address', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    await guardWorktreePush(runner, w.wt);
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const before = remoteSha(w, 'feature/x');
    const f = fakes();
    const out = await push(w, f, { key: 'ABC-1' });
    assert.equal(out.status, 'pushed', JSON.stringify(out));
    assert.equal(f.cards.length, 1, 'one consent card');
    assert.equal(f.reviews, 1);
    assert.notEqual(remoteSha(w, 'feature/x'), before);
    assert.equal(remoteSha(w, 'feature/x'), ok(w.wt, 'rev-parse', 'HEAD'));
    assert.deepEqual(f.cards[0]!.files, ['src/a.ts']);
    // the worktree's own plain push is still disabled afterwards
    commitIn(w.wt, 'src/a.ts', 'export const a = 3;\n');
    assert.notEqual(git(w.wt, 'push', 'origin', 'HEAD:refs/heads/feature/x').code, 0);
    // the person's own checkout is untouched
    assert.equal(git(w.main, 'config', '--get', 'remote.origin.pushurl').code, 1);
  } finally {
    w.done();
  }
});

test('M2: no yes, no push: a decline and a revise leave the remote as it was', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const before = remoteSha(w, 'feature/x');
    const no = await push(w, fakes({ answer: { action: 'decline' } }));
    assert.equal(no.status, 'declined');
    const rev = await push(w, fakes({ answer: { action: 'revise', instructions: 'rename it first' } }));
    assert.equal(rev.status, 'declined');
    assert.match(rev.status === 'declined' ? rev.message : '', /rename it first/);
    assert.equal(remoteSha(w, 'feature/x'), before);
  } finally {
    w.done();
  }
});

test('M2 gate: the secret scan refuses on its own and nothing is asked or pushed', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const before = remoteSha(w, 'feature/x');
    const f = fakes({ secret: true });
    const out = await push(w, f);
    assert.equal(out.status, 'refused');
    assert.equal(out.status === 'refused' ? out.gate : '', 'secret');
    assert.equal(f.cards.length, 0);
    assert.equal(f.reviews, 0, 'nothing is sent to the model when a probable secret is in the change');
    assert.equal(remoteSha(w, 'feature/x'), before);
    assert.ok(f.scans[0]!.includes('export const a = 2'), 'the scan was given the diff');
  } finally {
    w.done();
  }
});

test('M2 gate: docs missing refuse on their own', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const f = fakes({ docsGap: ['src/a.ts'] });
    const out = await push(w, f);
    assert.equal(out.status, 'refused');
    assert.equal(out.status === 'refused' ? out.gate : '', 'docs');
    assert.match(out.status === 'refused' ? out.message : '', /jobsUpdateDocs/);
    assert.equal(f.cards.length, 0);
    assert.equal(f.reviews, 0);
  } finally {
    w.done();
  }
});

test('M2 gate: a weakened test lists on the card and is never skipped by autonomy; only the person passes it', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/a.test.ts', "import { test } from 'node:test';\ntest('a', () => {\n});\n", 'drop the assertion');
    const before = remoteSha(w, 'feature/x');
    // autonomy ON (skip.commitPush) and the answer is the card's: the card is still asked, and a no keeps the remote as it was
    const f = fakes({ auto: true, answer: { action: 'decline' } });
    const out = await push(w, f);
    assert.equal(out.status, 'declined');
    assert.equal(f.cards.length, 1, 'autonomy did not skip the card');
    assert.match(f.cards[0]!.weakened ?? '', /removes an assertion/);
    assert.equal(remoteSha(w, 'feature/x'), before);
    // an AUTOMATIC yes (autonomous answer) on a weakened change is refused, as in the pipeline
    const auto = fakes({ answer: { action: 'approve', auto: 'autonomous' } });
    const out2 = await push(w, auto);
    assert.equal(out2.status, 'refused');
    assert.equal(out2.status === 'refused' ? out2.gate : '', 'tests-weakened');
    assert.equal(remoteSha(w, 'feature/x'), before);
    // the person's own yes passes it
    const yes = fakes();
    assert.equal((await push(w, yes)).status, 'pushed');
  } finally {
    w.done();
  }
});

test('M2 gate: Self mode with a blocking finding refuses, names it, and a second clean round pushes', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const state = newChatPushState();
    const f = fakes({ review: { ok: true, verdict: 'fix', findings: [blocker('a is returned unchecked')], criteria: [] } });
    f.ports.state = state;
    const first = await push(w, f);
    assert.equal(first.status, 'refused');
    assert.equal(first.status === 'refused' ? first.gate : '', 'self-review');
    assert.match(first.status === 'refused' ? first.message : '', /a is returned unchecked/);
    assert.equal(f.cards.length, 0, 'no card while a blocking finding is open');
    // the writer fixes it and commits; the same state (this window's memory) sees a clean review
    commitIn(w.wt, 'src/a.ts', 'export const a = 22;\n', 'fix');
    f.review = PASS;
    const second = await push(w, f);
    assert.equal(second.status, 'pushed', JSON.stringify(second));
  } finally {
    w.done();
  }
});

test('M2 gate: the SAME blocking finding twice stops at Needs you; a minor finding never stops it', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const f = fakes({ review: { ok: true, verdict: 'fix', findings: [blocker('a is returned unchecked')], criteria: [] } });
    assert.equal((await push(w, f)).status, 'refused');
    commitIn(w.wt, 'src/a.ts', 'export const a = 3;\n', 'tweak');
    const again = await push(w, f);
    assert.equal(again.status, 'needs-you');
    assert.match(again.status === 'needs-you' ? again.message : '', /no progress/);
    assert.equal(f.cards.length, 0);
    // minor only: goes on to the card
    const g = fakes({ review: { ok: true, verdict: 'fix', findings: [{ severity: 'minor', problem: 'naming', fix: 'rename' }], criteria: [] } });
    assert.equal((await push(w, g)).status, 'pushed');
  } finally {
    w.done();
  }
});

test('M2 gate: a review that cannot run fails closed (Needs you), also with no reviewer wired', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const before = remoteSha(w, 'feature/x');
    const f = fakes({ review: { ok: false, reason: 'the model refused', code: 'credit-cap' } });
    const out = await push(w, f);
    assert.equal(out.status, 'needs-you');
    const none = fakes();
    delete (none.ports as { review?: unknown }).review;
    assert.equal((await push(w, none)).status, 'needs-you');
    assert.equal(remoteSha(w, 'feature/x'), before);
  } finally {
    w.done();
  }
});

test('M2 floor: the default branch and a protected branch are never pushed, whatever the answers are', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    // the worktree is moved onto a protected-looking branch, and onto the default branch's name through a second worktree
    const rel = join(w.root, 'app-rel');
    ok(w.main, 'worktree', 'add', '-q', '-b', 'release/1.0', rel);
    commitIn(rel, 'src/a.ts', 'export const a = 9;\n');
    const f = fakes();
    const out = await pushChatJob(f.ports, { worktree: rel });
    assert.equal(out.status, 'refused');
    assert.equal(out.status === 'refused' ? out.gate : '', 'floor');
    assert.equal(f.cards.length, 0);
    assert.equal(remoteSha(w, 'release/1.0'), '');
    const ex = fakes();
    ex.ports.protectedBranches = () => ['feature/*'];
    const out2 = await push(w, ex);
    assert.equal(out2.status === 'refused' ? out2.gate : '', 'floor', 'the settings\' protected patterns are honoured');
    // detached HEAD
    ok(w.wt, 'checkout', '-q', '--detach');
    const out3 = await push(w, fakes());
    assert.equal(out3.status === 'refused' ? out3.gate : '', 'floor');
  } finally {
    w.done();
  }
});

test('M2 floor: the main branch itself, through its own linked worktree, is refused', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    ok(w.main, 'checkout', '-q', '-b', 'scratch');
    const mainWt = join(w.root, 'app-main');
    ok(w.main, 'worktree', 'add', '-q', mainWt, 'main');
    commitIn(mainWt, 'src/a.ts', 'export const a = 7;\n');
    const before = remoteSha(w, 'main');
    const out = await pushChatJob(fakes().ports, { worktree: mainWt });
    assert.equal(out.status === 'refused' ? out.gate : '', 'floor');
    assert.equal(remoteSha(w, 'main'), before);
  } finally {
    w.done();
  }
});

test('M2: the main checkout, a dirty worktree and a branch with nothing new are refused with their reasons', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    const onMain = await pushChatJob(fakes().ports, { worktree: w.main });
    assert.equal(onMain.status, 'refused');
    assert.equal(onMain.status === 'refused' ? onMain.gate : '', 'worktree');
    const nothing = await push(w, fakes());
    assert.equal(nothing.status === 'refused' ? nothing.gate : '', 'nothing');
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    writeFileSync(join(w.wt, 'src', 'dirty.ts'), 'x\n');
    const dirty = await push(w, fakes());
    assert.equal(dirty.status === 'refused' ? dirty.gate : '', 'dirty');
  } finally {
    w.done();
  }
});

test('M2: autonomy skips the card only through skip.commitPush', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const f = fakes({ auto: true });
    const out = await push(w, f);
    assert.equal(out.status, 'pushed');
    assert.equal(out.status === 'pushed' ? out.auto : false, true);
    assert.equal(f.cards.length, 0, 'no card');
    assert.equal(f.reviews, 1, 'the gates before the card still ran');
  } finally {
    w.done();
  }
});

test('M2: a force push is impossible: no argv shape carries one, and a non-fast-forward is refused by git', { timeout: 90_000 }, async () => {
  for (const bad of ['+feature/x', 'feature/x:other', '-f', '--force', 'a..b', '', 'x y', 'feature/x\n']) {
    assert.throws(() => chatPushArgs('https://example.invalid/r.git', bad), /plain|branch/i, `branch ${JSON.stringify(bad)} refused`);
  }
  const args = chatPushArgs('https://example.invalid/r.git', 'feature/x');
  assert.deepEqual(args, ['push', 'https://example.invalid/r.git', 'HEAD:refs/heads/feature/x']);
  assert.ok(!args.some((a) => /^-|^\+|force|mirror|delete/.test(a.replace(/^https:.*/, ''))), 'no flag, no + refspec');
  assert.throws(() => chatPushArgs('--force', 'feature/x'), /address/i);
  const w = world();
  try {
    // a teammate moves the remote branch; the local one diverges: the push is non-fast-forward and git refuses it
    const mate = join(w.root, 'mate');
    ok(w.root, 'clone', '-q', fwd(w.origin), mate);
    for (const [k, v] of [['user.email', 'm@example.invalid'], ['user.name', 'M'], ['commit.gpgsign', 'false']] as const) ok(mate, 'config', k, v);
    ok(mate, 'checkout', '-q', 'feature/x');
    commitIn(mate, 'src/mate.ts', 'export const m = 1;\n', 'mate');
    ok(mate, 'push', '-q', 'origin', 'feature/x');
    const theirs = remoteSha(w, 'feature/x');
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    // the worktree has not fetched: J.O.B.S fetches itself, sees the divergence, and refuses before asking or pushing
    const f = fakes();
    const out = await push(w, f);
    assert.notEqual(out.status, 'pushed');
    assert.equal(remoteSha(w, 'feature/x'), theirs, 'the teammate\'s commit is still the remote tip');
  } finally {
    w.done();
  }
});

test('M2: the push uses the real address even when the worktree\'s own push URL is disabled', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    await guardWorktreePush(runner, w.wt);
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    assert.equal(git(w.wt, 'config', '--worktree', '--get', 'remote.origin.pushurl').out.startsWith('jobs-push-disabled://'), true);
    assert.equal((await push(w, fakes())).status, 'pushed');
  } finally {
    w.done();
  }
});

test('M2: a worktree that was never guarded is guarded first, before anything else', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const f = fakes({ answer: { action: 'decline' } });
    await push(w, f);
    assert.equal(git(w.wt, 'config', '--worktree', '--get', 'remote.origin.pushurl').out.startsWith('jobs-push-disabled://'), true);
  } finally {
    w.done();
  }
});

test('M2: a merge commit from the base reviews only what the resolution changed', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    // the base moves (a test is removed there, legitimately) and a conflict-free file changes
    writeFileSync(join(w.main, 'src', 'a.test.ts'), "import { test } from 'node:test';\ntest('a', () => {\n});\n");
    ok(w.main, 'add', '-A');
    ok(w.main, 'commit', '-q', '-m', 'base drops an assertion');
    ok(w.main, 'push', '-q', 'origin', 'main');
    commitIn(w.wt, 'src/b.ts', 'export const b = 1;\n', 'branch work');
    ok(w.wt, 'push', '-q', 'origin', 'feature/x');
    ok(w.wt, 'fetch', '-q', 'origin');
    ok(w.wt, 'merge', '-q', '--no-edit', 'origin/main');
    const f = fakes();
    const out = await push(w, f);
    assert.equal(out.status, 'pushed', JSON.stringify(out));
    assert.equal(f.cards[0]!.weakened, undefined, 'the base\'s own test change is not the job\'s weakening');
    assert.deepEqual(f.cards[0]!.files, [], 'a clean merge has no file of its own');
  } finally {
    w.done();
  }
});

// The push-time consent for a workflow change and a destructive migration (rules workflow-change-asks, destructive-db-change-asks: Enforce).
import type { StructuredPlan } from '../devagent/pipeline/planContract.js';
const consentPlan = (items: StructuredPlan['items']): StructuredPlan => ({ plan: 'p', items, criteriaMapping: [], capabilities: [], risks: [] });
const WF_ITEM = { id: 'w', criterion: 1, files: [{ path: '.github/workflows/ci.yml' }], playbook: { secrets: 'NPM_TOKEN', permissions: 'contents: read', triggers: 'pull_request on main' } };
const MIG_ITEM = { id: 'm', criterion: 1, files: [{ path: 'db/migrations/0042_drop_legacy.sql' }], playbook: { reversible: 'no', dataLoss: 'yes: the legacy_users table is dropped' } };

test('B8b M6: a workflow change in a chat push names the file and the playbook secrets and permissions; autonomy neither skips the card nor answers it', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, '.github/workflows/ci.yml', 'name: ci\n', 'add a workflow');
    const before = remoteSha(w, 'feature/x');
    const withPlan = (f: Fakes): Fakes => ((f.ports.structuredPlan = async () => consentPlan([WF_ITEM])), f);
    // autonomy ON: the card is still asked
    const skip = withPlan(fakes({ auto: true, answer: { action: 'decline' } }));
    assert.equal((await push(w, skip, { key: 'ABC-1' })).status, 'declined');
    assert.equal(skip.cards.length, 1, 'skip.commitPush did not skip the card');
    assert.match(skip.cards[0]!.message, /GitHub workflow/);
    assert.match(skip.cards[0]!.message, /\.github\/workflows\/ci\.yml \(secrets: NPM_TOKEN; permissions: contents: read; triggers: pull_request on main\)/);
    assert.match(skip.cards[0]!.guard ?? '', /changes a GitHub workflow/);
    // an automatic yes is refused
    const auto = withPlan(fakes({ answer: { action: 'approve', auto: 'autonomous' } }));
    const out = await push(w, auto, { key: 'ABC-1' });
    assert.equal(out.status === 'refused' ? out.gate : out.status, 'consent');
    assert.equal(remoteSha(w, 'feature/x'), before, 'nothing was pushed');
    // the person's own yes passes
    assert.equal((await push(w, withPlan(fakes()), { key: 'ABC-1' })).status, 'pushed');
  } finally {
    w.done();
  }
});

test('D4: a chat push of a workflow change no plan covers is REFUSED (workflow-change-asks): no card, nothing pushed, the message names the file and Back to Planning', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, '.github/workflows/deploy.yml', 'name: deploy\n', 'add a workflow');
    const before = remoteSha(w, 'feature/x');
    const f = fakes({ answer: { action: 'approve' } });
    f.ports.structuredPlan = async () => consentPlan([{ id: 'a', criterion: 1, files: [{ path: 'src/a.ts' }] }]);
    const out = await push(w, f, { key: 'ABC-1' });
    assert.equal(out.status, 'refused');
    assert.equal(out.status === 'refused' ? out.gate : '', 'workflow');
    assert.match(out.status === 'refused' ? out.message : '', /\.github\/workflows\/deploy\.yml[\s\S]*Back to Planning/);
    assert.equal(f.cards.length, 0, 'no card: the person is not asked to consent to what no plan covers');
    assert.equal(remoteSha(w, 'feature/x'), before);
  } finally {
    w.done();
  }
});

test('B8b M6: a destructive migration in a chat push names the migration, its data-loss statement and reversibility', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'db/migrations/0042_drop_legacy.sql', 'drop table legacy_users;\n', 'drop it');
    const before = remoteSha(w, 'feature/x');
    const f = fakes({ answer: { action: 'approve', auto: 'autonomous' } });
    f.ports.structuredPlan = async () => consentPlan([MIG_ITEM]);
    const out = await push(w, f, { key: 'ABC-1' });
    assert.match(f.cards[0]!.message, /db\/migrations\/0042_drop_legacy\.sql: data loss: yes: the legacy_users table is dropped; reversible: no/);
    assert.equal(out.status === 'refused' ? out.gate : out.status, 'consent');
    assert.equal(remoteSha(w, 'feature/x'), before);
  } finally {
    w.done();
  }
});

test('B8b M6: an ordinary chat push carries no consent block and autonomy still skips the card', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const f = fakes({ auto: true });
    f.ports.structuredPlan = async () => consentPlan([{ id: 'a', criterion: 1, files: [{ path: 'src/a.ts' }] }]);
    const out = await push(w, f, { key: 'ABC-1' });
    assert.equal(out.status, 'pushed');
    assert.equal(f.cards.length, 0);
  } finally {
    w.done();
  }
});

test('A stop at `dirty` leaves exactly one Checks row (done: the floor passed) before the one failed Commit row, so no chip before it is done with no rows', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    writeFileSync(join(w.wt, 'src', 'dirty.ts'), 'x\n');
    const f = fakes();
    const rows: string[] = [];
    f.ports.note = (step, status) => void rows.push(`${step}:${status}`);
    const out = await push(w, f);
    assert.equal(out.status === 'refused' ? out.gate : '', 'dirty');
    assert.deepEqual(rows, ['checks:done', 'commit:failed']);
  } finally {
    w.done();
  }
});

test('A decision the person states is recorded only after they confirm it, and Self-Review gets every recorded decision and what the branch already carries', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    commitIn(w.wt, 'src/earlier.ts', 'export const acc1 = true;\n', 'ACC-1 done');
    ok(w.wt, 'push', '-q', 'origin', 'HEAD:refs/heads/feature/x');
    await guardWorktreePush(runner, w.wt);
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const seen: { decisions?: string[]; earlier?: string }[] = [];
    const stored: string[] = [];
    let confirm: GateAnswer = { action: 'decline' };
    const f = fakes();
    f.ports.review = async (i) => (seen.push({ ...(i.decisions ? { decisions: i.decisions } : {}), ...(i.earlier ? { earlier: i.earlier } : {}) }), PASS);
    f.ports.decisions = { read: async () => [...stored], confirm: async () => confirm, add: async (_k, t) => void stored.push(t) };
    const no = await pushChatJob(f.ports, { worktree: w.wt, key: 'ABC-1', decision: 'Remove docs/register.md from the repository; I keep it locally' });
    assert.equal(no.status, 'refused');
    assert.match(no.status === 'refused' ? no.message : '', /did not confirm the decision/);
    assert.deepEqual(stored, [], 'declined: nothing recorded');
    assert.equal(seen.length, 0, 'and nothing reviewed or pushed');
    confirm = { action: 'approve' };
    const yes = await pushChatJob(f.ports, { worktree: w.wt, key: 'ABC-1', decision: 'Remove docs/register.md from the repository; I keep it locally' });
    assert.equal(yes.status, 'pushed', JSON.stringify(yes));
    assert.deepEqual(stored, ['Remove docs/register.md from the repository; I keep it locally']);
    assert.deepEqual(seen[0]!.decisions, stored);
    assert.match(seen[0]!.earlier ?? '', /src\/earlier\.ts[\s\S]*acc1 = true/, 'the earlier pushed commit is context for the review');
    assert.ok(!(seen[0]!.earlier ?? '').includes('a = 2'), 'the new commit is not in the earlier part');
  } finally {
    w.done();
  }
});

test('The plan Self-Review reads on a chat push carries the decisions; 2.5.5: FIRST (they win, and a long plan never cuts them off)', () => {
  const t = withDecisions('## Approach\nKeep the register.', ['Remove the register']);
  assert.match(t, /^## Decisions the person made after the plan below was approved \(they win\)\n.*the decision is what the change must follow.*\n- Remove the register\n\n## Approach\nKeep the register\.$/s);
  assert.equal(withDecisions('plan', []), 'plan');
});

test('Work no chat job matches is never pushed without the card, and the card says it', { timeout: 90_000 }, async () => {
  const w = world();
  try {
    await guardWorktreePush(runner, w.wt);
    commitIn(w.wt, 'src/a.ts', 'export const a = 2;\n');
    const f = fakes({ auto: true, answer: { action: 'decline' } });
    const out = await push(w, f, { key: 'ABC-1', caution: 'No running chat job matches.' });
    assert.notEqual(out.status, 'pushed');
    assert.match(f.cards[0]!.message, /^No running chat job matches\./);
    assert.equal((await push(w, f, { key: 'ABC-1' })).status, 'pushed', 'with a job and Commit & Push on, no card as before');
  } finally {
    w.done();
  }
});
