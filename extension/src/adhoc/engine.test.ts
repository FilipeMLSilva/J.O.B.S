// `J.O.B.S: Promote to ticket` and `J.O.B.S: Re-key ticket` (C11): the
// refusals (degraded, PO mode, kill switch), the A7 three-option flow, the
// branch handling, and the re-key commands. Fakes only; no vscode, no process.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecordingRunner } from '../live/fakePorts.js';
import { AdHocEngine, stripKeyTag, titleFromBranch, type AdHocEngineDeps, type AdHocResult, type PendingPromotion, type PromotionDecision, type PromotionHold, type SuggestedTicket, type TicketChoicePort, type WorkDirPort, type WorkRef } from './engine.js';
import {
  FakeAdHocSidecar,
  FakeAdHocUi,
  FakePullRequests,
  FakeWorkspaceGit,
  FixedRepos,
  healthyGate,
  type UiScript,
} from './fakePorts.js';

// The options before 2026-10-27 (link, create it yourself, continue as TASK-0000): an answer already recorded is still understood, so the run
// tests below keep using them. The current options are `current`.
const decision: PromotionDecision = {
  id: 'TASK-0000:adhoc-promotion:main',
  question: 'Which ticket does it belong to?',
  context: 'c',
  options: [
    { label: 'Link an existing ticket', confidence: 0.45, recommended: true, action: 'link_existing_ticket' },
    { label: "I'll create it in Jira", confidence: 0.35, recommended: false, action: 'create_ticket_in_jira' },
    { label: 'Continue as TASK-0000', confidence: 0.2, recommended: false, action: 'continue_as_placeholder' },
  ],
};

const current: PromotionDecision = {
  id: 'TASK-0000:adhoc-promotion:main',
  question: 'Which ticket does it belong to?',
  context: 'c',
  options: [
    { label: 'Suggestion of existing ticket', confidence: 0.45, recommended: true, action: 'suggest_existing_ticket' },
    { label: 'Link to Jira ticket', confidence: 0.35, recommended: false, action: 'link_existing_ticket' },
    { label: 'Create new one', confidence: 0.2, recommended: false, action: 'create_ticket_in_jira' },
  ],
};

interface World {
  decision?: PromotionDecision;
  mode?: 'dev' | 'po';
  stopped?: boolean;
  runOutcome?: Record<string, unknown>;
  unfinished?: boolean;
}

function sidecar(world: World = {}) {
  return new FakeAdHocSidecar((method, params) => {
    const p = params as Record<string, unknown>;
    switch (method) {
      case 'mode/init':
        return { mode: world.mode ?? 'dev' };
      case 'control/status':
        return { stopped: world.stopped ?? false };
      case 'adhoc/promote':
        return { status: 'awaiting_decision', decision: world.decision ?? decision };
      case 'adhoc/branchName':
        return { branch: `jobs/${String(p.key).toLowerCase()}-add-a-limiter` };
      case 'decision/answer':
        return { outcome: { status: 'failed' } };
      case 'mode/taskStarted':
      case 'mode/taskFinished':
        return {};
      case 'adhoc/run':
        return {
          status: 'resolved',
          key: p.key,
          outcome: world.runOutcome ?? { status: 'verified', pr_url: 'https://example.invalid/pr/1', commits: ['a1 x'], files_touched: ['src/a.rs'] },
          unfinished: world.unfinished ?? p.key === 'TASK-0000',
        };
      case 'adhoc/rekeyPlan':
        return {
          status: 'planned',
          oldKey: 'TASK-0000',
          newKey: p.newKey,
          oldBranch: p.branch,
          newBranch: `jobs/${String(p.newKey).toLowerCase()}-add-a-limiter`,
          newPrTitle: `[${String(p.newKey)}] Add a limiter`,
        };
      case 'adhoc/rekeyRecord':
        return { ok: true };
      default:
        throw new Error(`unexpected sidecar method ${method}`);
    }
  });
}

function build(script: UiScript, opts: { world?: World; branch?: string; pr?: { number: number; url: string; title: string }; degraded?: string; onLinked?: (key: string, adhocId?: string) => void; workDir?: WorkDirPort; tickets?: TicketChoicePort; hold?: PromotionHold; closeout?: AdHocEngineDeps['closeout'] } = {}) {
  const sc = sidecar(opts.world);
  const ui = new FakeAdHocUi(script);
  const git = new FakeWorkspaceGit(opts.branch ?? 'main');
  const prs = new FakePullRequests(opts.pr);
  const runner = new RecordingRunner(() => ({ code: 0, stdout: '', stderr: '' }));
  const engine = new AdHocEngine({
    sidecar: sc,
    degraded: opts.degraded ? () => ({ refusalFor: () => opts.degraded }) : healthyGate,
    ui,
    storagePath: '/storage',
    git,
    repos: new FixedRepos(),
    prs,
    runner,
    cwd: '/work',
    ...(opts.onLinked ? { onLinked: opts.onLinked } : {}),
    ...(opts.workDir ? { workDir: opts.workDir } : {}),
    ...(opts.tickets ? { tickets: opts.tickets } : {}),
    ...(opts.hold ? { hold: opts.hold } : {}),
    ...(opts.closeout ? { closeout: opts.closeout } : {}),
  });
  return { engine, sc, ui, git, prs, runner };
}

// ------------------------------------------------------------------ refusals

test('promote is refused while degraded, in PO mode, and when the kill switch is latched, before anything is asked', async () => {
  const degraded = build({ pick: 3 }, { degraded: 'The MCP server is not responding.' });
  assert.deepEqual(await degraded.engine.promote(), { kind: 'refused', reason: 'The MCP server is not responding.' });

  const po = build({ pick: 3 }, { world: { mode: 'po' } });
  const poResult = await po.engine.promote();
  assert.equal(poResult.kind, 'refused');
  assert.match(poResult.kind === 'refused' ? poResult.reason : '', /Dev-mode command and J\.O\.B\.S is in PO mode/);

  const stopped = build({ pick: 3 }, { world: { stopped: true } });
  const stoppedResult = await stopped.engine.promote();
  assert.match(stoppedResult.kind === 'refused' ? stoppedResult.reason : '', /J\.O\.B\.S is stopped/);

  for (const t of [degraded, po, stopped]) {
    assert.ok(!t.sc.methods.includes('adhoc/promote'), 'no decision was raised');
    assert.ok(!t.sc.methods.includes('adhoc/run'));
    assert.equal(t.ui.decisions.length, 0, 'the popup never opened');
    assert.equal(t.git.created.length, 0);
    assert.equal(t.ui.warns.length, 1);
  }
});

test('re-key is refused in the same three cases, and changes nothing', async () => {
  const pr = { number: 7, url: 'u', title: '[TASK-0000] Add a limiter' };
  const cases = [
    build({ keys: ['ABC-1'] }, { degraded: 'down', pr }),
    build({ keys: ['ABC-1'] }, { world: { mode: 'po' }, pr }),
    build({ keys: ['ABC-1'] }, { world: { stopped: true }, pr }),
  ];
  for (const t of cases) {
    const result = await t.engine.rekey();
    assert.equal(result.kind, 'refused');
    assert.equal(t.runner.calls.length, 0);
    assert.ok(!t.sc.methods.includes('adhoc/rekeyPlan'));
  }
});

// ------------------------------------------------------------ the A7 popup

test('option 3 continues as TASK-0000: branch created from the default branch, run started, flagged unfinished', async () => {
  const t = build({ pick: 3 });
  const result = await t.engine.promote();

  assert.deepEqual(result, { kind: 'resolved', status: 'verified', key: 'TASK-0000', prUrl: 'https://example.invalid/pr/1', unfinished: true });
  assert.equal(t.ui.decisions.length, 1, 'the popup showed the decision');
  assert.equal(t.ui.decisions[0].options.length, 3);
  assert.deepEqual(t.git.created, ['jobs/task-0000-add-a-limiter']);
  assert.deepEqual(t.sc.paramsOf('adhoc/run'), {
    key: 'TASK-0000',
    repo: 'example-org/example-repo',
    branch: 'jobs/task-0000-add-a-limiter',
    base: 'main',
    title: 'Add a limiter',
    storagePath: '/storage',
  });
  const answer = t.sc.calls.find((c) => c.method === 'decision/answer');
  assert.deepEqual(answer?.params, { id: decision.id, answer: { kind: 'chosen', option: 3, why: null } });
  assert.ok(t.ui.warns.some((w) => /flagged unfinished/.test(w) && /Re-key ticket/.test(w)));
  assert.deepEqual(t.sc.methods.filter((m) => m.startsWith('mode/task')), ['mode/taskStarted', 'mode/taskFinished']);
  assert.equal(t.engine.running, false);
});

test('option 1 links an existing ticket: asks for the key, normalises it, and the PR carries it with no unfinished flag', async () => {
  const t = build({ pick: 1, keys: [' abc-123 '] });
  const result = await t.engine.promote();
  assert.equal(result.kind, 'resolved');
  assert.deepEqual(t.ui.keyPurposes, ['link']);
  assert.equal((t.sc.paramsOf('adhoc/run') as { key: string }).key, 'ABC-123');
  assert.deepEqual(t.git.created, ['jobs/abc-123-add-a-limiter']);
  assert.ok(t.ui.warns.length === 0, 'a real key is not flagged');
});

test('ON PURPOSE 2026-10-27: the create option no longer waits for a ticket made by hand: J.O.B.S creates it (see the A7 tests below)', async () => {
  const t = build({ pick: 2 }, { tickets: tickets({ created: { key: 'XYZ-9', title: 'Add a limiter' } }).port });
  const result = await t.engine.promote();
  assert.equal(result.kind, 'resolved');
  assert.deepEqual(t.ui.keyPurposes, [], 'no key is asked');
  assert.equal((t.sc.paramsOf('adhoc/run') as { key: string }).key, 'XYZ-9');
});

test('the create option with no Jira side refuses with what to do, and records the answer', async () => {
  const t = build({ pick: 2 });
  const r = await t.engine.promote();
  assert.match(r.kind === 'refused' ? r.reason : '', /cannot reach Jira.*Link to Jira ticket/);
  assert.ok(!t.sc.methods.includes('adhoc/run'));
  const answer = t.sc.calls.find((c) => c.method === 'decision/answer')?.params as { answer: { kind: string } };
  assert.equal(answer.answer.kind, 'other');
});

test('dismissing the popup cancels and answers the decision so it does not linger', async () => {
  const t = build({ pick: undefined });
  assert.deepEqual(await t.engine.promote(), { kind: 'cancelled' });
  assert.ok(t.sc.methods.includes('decision/answer'));
  assert.ok(!t.sc.methods.includes('adhoc/run'));
  assert.equal(t.git.created.length, 0);
});

test('an invalid key, or the placeholder typed as if it were real, is refused without starting anything', async () => {
  const bad = build({ pick: 1, keys: ['not a key'] });
  assert.equal((await bad.engine.promote()).kind, 'refused');
  assert.ok(!bad.sc.methods.includes('adhoc/run'));
  assert.equal(bad.git.created.length, 0);

  const placeholder = build({ pick: 1, keys: ['task-0000'] });
  const r = await placeholder.engine.promote();
  assert.match(r.kind === 'refused' ? r.reason : '', /placeholder/);
  assert.ok(!placeholder.sc.methods.includes('adhoc/run'));
});

test('ON PURPOSE 2026-10-27: work on a branch named otherwise is renamed to the branch standard (no pull request: the local branch only)', async () => {
  const t = build({ pick: 3 }, { branch: 'feature/add_a_limiter' });
  await t.engine.promote();
  assert.equal(t.git.created.length, 0, 'no new branch: the same one, renamed');
  assert.deepEqual(t.runner.lines, ['git branch -m feature/add_a_limiter jobs/task-0000-add-a-limiter']);
  assert.equal((t.sc.paramsOf('adhoc/run') as { branch: string }).branch, 'jobs/task-0000-add-a-limiter');
  assert.ok(t.ui.infos.some((m) => m.startsWith('Renamed feature/add_a_limiter to jobs/task-0000-add-a-limiter')));
});

test('With an open pull request the rename keeps it (GitHub\'s rename, local branch, upstream) and retitles it; a branch already standard is left alone', async () => {
  const pr = { number: 7, url: 'https://github.com/o/r/pull/7', title: 'old title' };
  const t = build({ pick: 2, keys: ['abc-21'] }, { world: { decision: current }, branch: 'feature/ABC-0000-debug-menu', pr });
  await t.engine.promote();
  assert.deepEqual(t.runner.lines, [
    'gh api -X POST repos/example-org/example-repo/branches/feature%2FABC-0000-debug-menu/rename -f new_name=jobs/abc-21-add-a-limiter',
    'git branch -m feature/ABC-0000-debug-menu jobs/abc-21-add-a-limiter',
    'git fetch origin',
    'git branch --set-upstream-to=origin/jobs/abc-21-add-a-limiter jobs/abc-21-add-a-limiter',
  ]);
  assert.deepEqual(t.prs.retitled, [{ number: 7, title: '[ABC-21] - Add a limiter' }]);
  assert.equal((t.sc.paramsOf('adhoc/run') as { branch: string }).branch, 'jobs/abc-21-add-a-limiter');

  const standard = build({ pick: 2, keys: ['abc-21'] }, { world: { decision: current }, branch: 'jobs/abc-21-add-a-limiter' });
  await standard.engine.promote();
  assert.deepEqual(standard.runner.lines, []);
});

test('A rename that fails refuses with what was done, and nothing runs', async () => {
  const t = build({ pick: 3 }, { branch: 'feature/add_a_limiter' });
  (t.runner as unknown as { responder: unknown }).responder = () => ({ code: 128, stdout: '', stderr: 'fatal: a branch named jobs/task-0000-add-a-limiter already exists' });
  const r = await t.engine.promote();
  assert.match(r.kind === 'refused' ? r.reason : '', /could not rename feature\/add_a_limiter to jobs\/task-0000-add-a-limiter.*already exists/);
  assert.ok(!t.sc.methods.includes('adhoc/run'));
});

test('a detached HEAD is refused', async () => {
  const t = build({ pick: 3 }, { branch: 'HEAD' });
  const r = await t.engine.promote();
  assert.match(r.kind === 'refused' ? r.reason : '', /detached HEAD/);
});

test('a failed or secret-blocked run is reported, not treated as success', async () => {
  const blocked = build({ pick: 3 }, { world: { runOutcome: { status: 'secret_blocked', secret_labels: ['GitHub token'] } } });
  const r = await blocked.engine.promote();
  assert.deepEqual(r, { kind: 'resolved', status: 'secret_blocked', key: 'TASK-0000' });
  assert.ok(blocked.ui.errors.some((m) => /secret/.test(m)));

  const failed = build({ pick: 3 }, { world: { runOutcome: { status: 'failed', stage: 'verify', reason: 'the branch has no commits' } } });
  await failed.engine.promote();
  assert.ok(failed.ui.errors.some((m) => /verify.*no commits/.test(m)));
});

// ------------------------------------------------------------------- re-key

test('re-key plans in Rust, runs the exact git/gh commands, records it, and reports the new branch and title', async () => {
  const pr = { number: 7, url: 'https://github.com/o/r/pull/7', title: '[TASK-0000] Add a limiter' };
  const t = build({ keys: ['abc-123'] }, { branch: 'jobs/task-0000-add-a-limiter', pr });
  const result = await t.engine.rekey();

  assert.equal(result.kind, 'rekeyed');
  assert.deepEqual(t.sc.paramsOf('adhoc/rekeyPlan'), {
    storagePath: '/storage',
    oldKey: 'TASK-0000',
    newKey: 'ABC-123',
    branch: 'jobs/task-0000-add-a-limiter',
    title: 'Add a limiter',
    currentPrTitle: '[TASK-0000] Add a limiter',
  });
  assert.deepEqual(t.runner.lines, [
    'gh api -X POST repos/example-org/example-repo/branches/jobs%2Ftask-0000-add-a-limiter/rename -f new_name=jobs/abc-123-add-a-limiter',
    'git branch -m jobs/task-0000-add-a-limiter jobs/abc-123-add-a-limiter',
    'git fetch origin',
    'git branch --set-upstream-to=origin/jobs/abc-123-add-a-limiter jobs/abc-123-add-a-limiter',
  ]);
  assert.deepEqual(t.prs.retitled, [{ number: 7, title: '[ABC-123] Add a limiter' }]);
  assert.deepEqual(t.sc.paramsOf('adhoc/rekeyRecord'), {
    storagePath: '/storage',
    oldKey: 'TASK-0000',
    newKey: 'ABC-123',
    oldBranch: 'jobs/task-0000-add-a-limiter',
    newBranch: 'jobs/abc-123-add-a-limiter',
    prUrl: 'https://github.com/o/r/pull/7',
  });
  assert.ok(t.ui.infos.some((m) => /Re-keyed TASK-0000 to ABC-123/.test(m) && /\[ABC-123\] Add a limiter/.test(m)));
});

test('re-key with no open PR renames only the local branch', async () => {
  const t = build({ keys: ['ABC-5'] }, { branch: 'jobs/task-0000-add-a-limiter' });
  const result = await t.engine.rekey();
  assert.equal(result.kind, 'rekeyed');
  assert.deepEqual(t.runner.lines, ['git branch -m jobs/task-0000-add-a-limiter jobs/abc-5-add-a-limiter']);
});

test('re-key refuses a branch that is not a TASK-0000 run, and a bad or placeholder key', async () => {
  const notPlaceholder = build({ keys: ['ABC-1'] }, { branch: 'jobs/abc-1-x', pr: { number: 2, url: 'u', title: '[ABC-1] x' } });
  const r = await notPlaceholder.engine.rekey();
  assert.match(r.kind === 'refused' ? r.reason : '', /not a TASK-0000 run/);
  assert.equal(notPlaceholder.runner.calls.length, 0);

  const bad = build({ keys: ['nope'] }, { branch: 'jobs/task-0000-x' });
  assert.equal((await bad.engine.rekey()).kind, 'refused');
  assert.equal(bad.runner.calls.length, 0);

  const same = build({ keys: ['TASK-0000'] }, { branch: 'jobs/task-0000-x' });
  assert.equal((await same.engine.rekey()).kind, 'refused');
  assert.equal(same.runner.calls.length, 0);
});

test('a failing re-key command is reported and nothing is written to the ledger', async () => {
  const t = build({ keys: ['ABC-1'] }, { branch: 'jobs/task-0000-x' });
  // A runner whose git always fails.
  const failing = new AdHocEngine({
    sidecar: t.sc,
    degraded: healthyGate,
    ui: t.ui,
    storagePath: '/storage',
    git: new FakeWorkspaceGit('jobs/task-0000-x'),
    repos: new FixedRepos(),
    prs: new FakePullRequests(undefined),
    runner: new RecordingRunner(() => ({ code: 1, stdout: '', stderr: 'fatal: nope' })),
    cwd: undefined,
  });
  const r = await failing.rekey();
  assert.equal(r.kind, 'error');
  assert.ok(!t.sc.methods.includes('adhoc/rekeyRecord'));
  assert.ok(t.ui.errors.some((m) => /fatal: nope/.test(m)));
});

test('unfinished runs are read from the sidecar for the inbox', async () => {
  const sc = new FakeAdHocSidecar(() => ({ unfinished: [{ key: 'TASK-0000', branch: 'jobs/task-0000-x', prUrl: 'u', reason: 'r' }] }));
  const engine = new AdHocEngine({
    sidecar: sc,
    degraded: healthyGate,
    ui: new FakeAdHocUi({}),
    storagePath: '/storage',
    git: new FakeWorkspaceGit(),
    repos: new FixedRepos(),
    prs: new FakePullRequests(),
    runner: new RecordingRunner(),
    cwd: undefined,
  });
  assert.equal((await engine.listUnfinished())[0].key, 'TASK-0000');
  assert.deepEqual(sc.calls[0], { method: 'adhoc/unfinished', params: { storagePath: '/storage' } });
});

test('title helpers', () => {
  assert.equal(titleFromBranch('jobs/task-0000-add-a-limiter'), 'add a limiter');
  assert.equal(titleFromBranch('feature/TASK-0000-add-a-limiter'), 'add a limiter');
  assert.equal(titleFromBranch('feature/add_a_limiter'), 'add a limiter');
  assert.equal(titleFromBranch('main'), 'main');
  assert.equal(stripKeyTag('[TASK-0000] Add a limiter'), 'Add a limiter');
  assert.equal(stripKeyTag('No tag'), 'No tag');
});

// ------------------------------------------------------- D3 (2026-10-16): ad-hoc work linked with a ticket is a change of work

test('linking, creating-then-keying and re-keying tell the master chat the real key; continuing as the placeholder and a refused key do not', async () => {
  const linked: string[] = [];
  const onLinked = (k: string): void => void linked.push(k);
  await build({ pick: 1, keys: [' abc-123 '] }, { onLinked }).engine.promote();
  await build({ pick: 2 }, { onLinked, tickets: tickets({ created: { key: 'ABC-909', title: 't' } }).port }).engine.promote();
  assert.deepEqual(linked, ['ABC-123', 'ABC-909']);
  await build({ pick: 3 }, { onLinked }).engine.promote();
  await build({ pick: 1, keys: ['not a key'] }, { onLinked }).engine.promote();
  await build({ pick: 1, keys: ['task-0000'] }, { onLinked }).engine.promote();
  assert.deepEqual(linked, ['ABC-123', 'ABC-909'], 'the placeholder and a bad key are not a link');
  const pr = { number: 7, url: 'https://github.com/o/r/pull/7', title: '[TASK-0000] Add a limiter' };
  await build({ keys: ['abc-124'] }, { branch: 'jobs/task-0000-add-a-limiter', pr, onLinked }).engine.rekey();
  assert.deepEqual(linked, ['ABC-123', 'ABC-909', 'ABC-124']);
});

test('a master chat hook that throws never breaks the run or the re-key', async () => {
  const boom = (): never => {
    throw new Error('master chat is gone');
  };
  const run = await build({ pick: 1, keys: ['ABC-5'] }, { onLinked: boom }).engine.promote();
  assert.equal(run.kind, 'resolved');
  const re = await build({ keys: ['ABC-6'] }, { branch: 'jobs/task-0000-x' , onLinked: boom }).engine.rekey();
  assert.equal(re.kind, 'rekeyed');
});


function workDir(answer: Awaited<ReturnType<WorkDirPort['choose']>>) {
  const asked: { purpose: string; adhocId?: string }[] = [];
  const used: string[] = [];
  const port: WorkDirPort = {
    choose: async (purpose, adhocId) => {
      asked.push({ purpose, ...(adhocId ? { adhocId } : {}) });
      return answer;
    },
    use: (dir) => void used.push(dir),
  };
  return { port, asked, used };
}

test('promote asks which folder the work is in (with the ad-hoc item), points the ports at it before any git, and links that item', async () => {
  const w = workDir({ dir: '/ws/app', why: 'Working in app: the chat edited 3 files there.' });
  const linked: [string, string | undefined][] = [];
  const t = build({ pick: 1, keys: ['ABC-1'] }, { workDir: w.port, onLinked: (k, id) => void linked.push([k, id]) });
  const r = await t.engine.promote({ adhocId: 'chat-x' });
  assert.equal(r.kind, 'resolved');
  assert.deepEqual(w.asked, [{ purpose: 'promote', adhocId: 'chat-x' }]);
  assert.deepEqual(w.used, ['/ws/app']);
  assert.ok(t.ui.infos.some((m) => m.includes('the chat edited 3 files')), 'the person is told which repository, and why');
  assert.deepEqual(linked, [['ABC-1', 'chat-x']], 'the promoted item is the one the person clicked, not the last active one');
});

test('a dismissed repository picker cancels, and no repository found refuses, both before anything is asked or run', async () => {
  const cancelled = build({ pick: 1, keys: ['ABC-1'] }, { workDir: workDir({ cancelled: true }).port });
  assert.deepEqual(await cancelled.engine.promote({ adhocId: 'chat-x' }), { kind: 'cancelled' });
  assert.ok(!cancelled.sc.methods.includes('adhoc/promote'));
  const none = build({ pick: 1, keys: ['ABC-1'] }, { workDir: workDir({ none: 'no repository here' }).port });
  assert.deepEqual(await none.engine.promote(), { kind: 'refused', reason: 'no repository here' });
  assert.ok(!none.sc.methods.includes('adhoc/promote'));
  const throws = build({ pick: 1 }, { workDir: { choose: async () => { throw new Error('disk gone'); }, use: () => undefined } });
  const r = await throws.engine.promote();
  assert.equal(r.kind, 'refused');
  assert.match((r as { reason: string }).reason, /could not tell which repository.*disk gone/);
});

test('re-key runs its commands in the chosen folder; with no WorkDirPort, everything stays in cwd as before', async () => {
  const pr = { number: 7, url: 'https://github.com/o/r/pull/7', title: '[TASK-0000] Add a limiter' };
  const w = workDir({ dir: '/ws/app' });
  const t = build({ keys: ['ABC-9'] }, { branch: 'jobs/task-0000-add-a-limiter', pr, workDir: w.port });
  assert.equal((await t.engine.rekey()).kind, 'rekeyed');
  assert.deepEqual(w.asked, [{ purpose: 'rekey' }]);
  assert.ok(t.runner.calls.length > 0 && t.runner.calls.every((c) => c.cwd === '/ws/app'), 'every re-key command runs in the chosen folder');
  const plain = build({ keys: ['ABC-9'] }, { branch: 'jobs/task-0000-add-a-limiter', pr });
  await plain.engine.rekey();
  assert.ok(plain.runner.calls.every((c) => c.cwd === '/work'));
});


function tickets(o: { list?: SuggestedTicket[]; created?: { key: string; title: string } | { error: string }; suggestFails?: string } = {}) {
  const asked: { suggest: WorkRef[]; create: WorkRef[] } = { suggest: [], create: [] };
  const port: TicketChoicePort = {
    suggest: async (w) => {
      asked.suggest.push(w);
      if (o.suggestFails) throw new Error(o.suggestFails);
      return o.list ?? [];
    },
    create: async (w) => (asked.create.push(w), o.created ?? { key: 'ABC-901', title: w.title }),
  };
  return { port, asked };
}
const S = (key: string, title = 't'): SuggestedTicket => ({ key, title, status: 'To Do', reason: 'its title mentions limiter' });

test('suggestion: J.O.B.S searches with the work (repo, branch, default branch, title), the person picks one, and the run carries that key', async () => {
  const k = tickets({ list: [S('ABC-7', 'Rate limiter'), S('ABC-8')] });
  const linked: string[] = [];
  const t = build({ pick: 1, suggestion: { key: 'ABC-7' } }, { world: { decision: current }, tickets: k.port, onLinked: (key) => void linked.push(key) });
  const r = await t.engine.promote({ adhocId: 'chat-x' });
  assert.equal(r.kind, 'resolved');
  assert.deepEqual(k.asked.suggest, [{ repo: 'example-org/example-repo', branch: 'main', base: 'main', title: 'Add a limiter', adhocId: 'chat-x' }], 'the ad-hoc item rides along, its chat says why');
  assert.deepEqual(t.ui.suggestionLists[0]!.map((s) => s.key), ['ABC-7', 'ABC-8']);
  assert.equal((t.sc.paramsOf('adhoc/run') as { key: string }).key, 'ABC-7');
  assert.deepEqual(linked, ['ABC-7']);
  assert.equal(k.asked.create.length, 0, 'nothing is created');
  const answer = t.sc.calls.find((c) => c.method === 'decision/answer')?.params as { answer: unknown };
  assert.deepEqual(answer.answer, { kind: 'chosen', option: 1, why: null });
});

test('suggestion: none found, or the search failed, still offers Link and Create from the same list', async () => {
  const none = build({ pick: 1, suggestion: { other: 'link' }, keys: ['abc-5'] }, { world: { decision: current }, tickets: tickets().port });
  assert.equal((await none.engine.promote()).kind, 'resolved');
  assert.deepEqual(none.ui.suggestionLists, [[]]);
  assert.deepEqual(none.ui.keyPurposes, ['link']);
  assert.equal((none.sc.paramsOf('adhoc/run') as { key: string }).key, 'ABC-5');

  const k = tickets({ suggestFails: 'HTTP 401' });
  const failed = build({ pick: 1, suggestion: { other: 'create' } }, { world: { decision: current }, tickets: k.port });
  assert.equal((await failed.engine.promote()).kind, 'resolved');
  assert.ok(failed.ui.warns.some((w) => /could not search Jira \(HTTP 401\)/.test(w)));
  assert.equal(k.asked.create.length, 1);
  assert.equal((failed.sc.paramsOf('adhoc/run') as { key: string }).key, 'ABC-901');

  const dismissed = build({ pick: 1, suggestion: undefined }, { world: { decision: current }, tickets: tickets({ list: [S('ABC-7')] }).port });
  assert.deepEqual(await dismissed.engine.promote(), { kind: 'cancelled' });
  assert.ok(!dismissed.sc.methods.includes('adhoc/run'));
});

test('link: the person gives the key (the old option 1, now second)', async () => {
  const t = build({ pick: 2, keys: [' abc-123 '] }, { world: { decision: current }, tickets: tickets().port });
  assert.equal((await t.engine.promote()).kind, 'resolved');
  assert.deepEqual(t.ui.keyPurposes, ['link']);
  assert.equal((t.sc.paramsOf('adhoc/run') as { key: string }).key, 'ABC-123');
});

test('create: J.O.B.S creates the ticket with no further question, the decision is answered BEFORE the write, and the run carries the new key', async () => {
  const k = tickets({ created: { key: 'ABC-99', title: 'Add a limiter' } });
  const linked: string[] = [];
  const t = build({ pick: 3 }, { world: { decision: current }, tickets: k.port, onLinked: (key) => void linked.push(key) });
  const r = await t.engine.promote();
  assert.equal(r.kind, 'resolved');
  assert.equal(k.asked.create.length, 1);
  assert.deepEqual(t.ui.keyPurposes, [], 'no key is asked');
  assert.ok(t.ui.infos.some((m) => m === 'Created ABC-99 in Jira: Add a limiter'));
  assert.equal((t.sc.paramsOf('adhoc/run') as { key: string }).key, 'ABC-99');
  assert.deepEqual(linked, ['ABC-99']);
  const methods = t.sc.methods;
  assert.equal(methods.filter((m) => m === 'decision/answer').length, 1, 'answered once');
  assert.ok(methods.indexOf('decision/answer') < methods.indexOf('mode/taskStarted'), 'the question is answered before the write and the run, so the PO hand-off is not held by it');
});

test('create: a failed creation refuses with its reason and starts nothing', async () => {
  const t = build({ pick: 3 }, { world: { decision: current }, tickets: tickets({ created: { error: 'The switch to PO mode was refused' } }).port });
  const r = await t.engine.promote();
  assert.deepEqual(r, { kind: 'refused', reason: 'The switch to PO mode was refused' });
  assert.ok(!t.sc.methods.includes('adhoc/run'));
  assert.equal(t.git.created.length, 0);
});


function holder() {
  const seen: string[] = [];
  const held: { p: PendingPromotion; adhocId?: string }[] = [];
  const results: AdHocResult[] = [];
  const hold: PromotionHold = {
    promoted: (p, adhocId) => void (seen.push(`promoted ${p.key}`), held.push({ p, ...(adhocId ? { adhocId } : {}) })),
    starting: (p) => void seen.push(`starting ${p.key} on ${p.branch}`),
    progress: (key, m) => void seen.push(`progress ${key}: ${m}`),
    finished: (key, r) => void (seen.push(`finished ${key}: ${r.kind}`), results.push(r)),
  };
  return { hold, seen, held, results };
}

test('with a hold, Promote stops once the ticket is chosen: nothing is pushed, no branch is made, the run waits for Resume', async () => {
  const h = holder();
  const t = build({ pick: 3 }, { world: { decision: current }, tickets: tickets({ created: { key: 'ABC-21', title: 'Add a limiter' } }).port, hold: h.hold, workDir: workDir({ dir: '/ws/app' }).port });
  const r = await t.engine.promote({ adhocId: 'chat-a' });
  assert.deepEqual(r, { kind: 'promoted', key: 'ABC-21' });
  assert.deepEqual(h.held, [{ p: { key: 'ABC-21', repo: 'example-org/example-repo', branch: 'main', base: 'main', title: 'Add a limiter', dir: '/ws/app' }, adhocId: 'chat-a' }]);
  assert.ok(!t.sc.methods.includes('adhoc/run'));
  assert.ok(!t.sc.methods.includes('mode/taskStarted'));
  assert.equal(t.git.created.length, 0);
  assert.ok(t.ui.infos.some((m) => /Promoted to ABC-21\. In the cockpit: Resume .*Don't start leaves ABC-21 as it is/.test(m)));
});

test('Resume carries on in the work\'s folder: the branch is made from the default branch, the run is told to the cockpit start to end', async () => {
  const h = holder();
  const w = workDir({ dir: '/ws/app' });
  const t = build({}, { hold: h.hold, workDir: w.port });
  const r = await t.engine.resume({ key: 'ABC-21', repo: 'example-org/example-repo', branch: 'main', base: 'main', title: 'Add a limiter', dir: '/ws/app' });
  assert.equal(r.kind, 'resolved');
  assert.deepEqual(w.used, ['/ws/app']);
  assert.deepEqual(t.git.created, ['jobs/abc-21-add-a-limiter']);
  assert.equal((t.sc.paramsOf('adhoc/run') as { key: string; branch: string }).branch, 'jobs/abc-21-add-a-limiter');
  assert.deepEqual(h.seen, ['starting ABC-21 on jobs/abc-21-add-a-limiter', 'finished ABC-21: resolved']);
  t.engine.progress('nothing in flight');
  assert.equal(h.seen.length, 2, 'progress outside a run is not told');
});

test('Resume is refused, and nothing starts, when the checkout moved to another branch, or in PO mode', async () => {
  const h = holder();
  const moved = build({}, { hold: h.hold, branch: 'feature/other' });
  const r = await moved.engine.resume({ key: 'ABC-21', repo: 'example-org/example-repo', branch: 'feature/x', base: 'main', title: 't' });
  assert.match(r.kind === 'refused' ? r.reason : '', /on feature\/other now, not on feature\/x.*Switch back/);
  assert.ok(!moved.sc.methods.includes('adhoc/run'));
  const po = build({}, { hold: h.hold, world: { mode: 'po' }, branch: 'feature/x' });
  assert.equal((await po.engine.resume({ key: 'ABC-21', repo: 'example-org/example-repo', branch: 'feature/x', base: 'main', title: 't' })).kind, 'refused');
  assert.deepEqual(h.seen, [], 'the cockpit is told nothing for a refused Resume: it stays held');
});

test('Resume closes the work out first (checks, documentation) in its folder on its branch as it is; a refusal makes no branch, pushes nothing and keeps it held', async () => {
  const h = holder();
  const seen: unknown[] = [];
  const refused = build({}, { hold: h.hold, workDir: workDir({ dir: '/ws/app' }).port, closeout: async (i) => (seen.push(i), { ok: false, reason: 'The checks of ABC-21 failed, so nothing was pushed.' }) });
  const r = await refused.engine.resume({ key: 'ABC-21', repo: 'example-org/example-repo', branch: 'main', base: 'main', title: 'Add a limiter', dir: '/ws/app' });
  assert.deepEqual(r, { kind: 'refused', reason: 'The checks of ABC-21 failed, so nothing was pushed.' });
  assert.deepEqual(seen, [{ dir: '/ws/app', key: 'ABC-21', repo: 'example-org/example-repo', branch: 'main', base: 'main' }]);
  assert.equal(refused.git.created.length, 0, 'no branch made');
  assert.ok(!refused.sc.methods.includes('adhoc/run'), 'nothing pushed');
  assert.deepEqual(h.seen, [], 'still held: Resume is offered again');
  const ok = build({}, { hold: h.hold, workDir: workDir({ dir: '/ws/app' }).port, closeout: async () => ({ ok: true, note: 'Checks: passed. Documentation updated: docs/a.md.' }) });
  assert.equal((await ok.engine.resume({ key: 'ABC-21', repo: 'example-org/example-repo', branch: 'main', base: 'main', title: 'Add a limiter', dir: '/ws/app' })).kind, 'resolved');
  assert.ok(ok.ui.infos.includes('ABC-21: Checks: passed. Documentation updated: docs/a.md.'));
  assert.ok(ok.sc.methods.includes('adhoc/run'));
});
