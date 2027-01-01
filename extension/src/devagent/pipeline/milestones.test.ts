// The nine milestones of a Dev pipeline run, with fakes only (no git, no editor). What is proved:
//   - the order of the steps as the run announces and records them, a skipped Validation absent from the recorded list, `auto` on a step whose question
//     is skipped, and a mid-run toggle NOT reshaping the recorded list;
//   - NOTHING is committed before the Commit & Push question is answered (the commit comes after it, never before);
//   - a revise goes back to the right step (a plan revise to the planner, a code revise to Development) and the bar goes back by the explicit line only;
//   - the gate data the cockpit needs (`gateFiles` while a gate is pending), the autonomy decisions per gate and their Activity lines;
//   - the seams the wave-2 team orchestrator replaces: `deps.writer` and `emitPhase`.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApprovalPort } from '../../autonomy/approvals.js';
import { ALL_SKIPPED, NONE_SKIPPED, skipsAction, type SkipSettings } from '../../autonomy/perGate.js';
import type { TestingPort } from '../../testing/proof.js';
import type { ChangeFile, RunStep, StepProgress } from '../../cockpit/ledger.js';
import type { DevAgentInput, DevAgentResult } from '../engine.js';
import { FakeUi } from '../fakePorts.js';
import type { PipelineGitPort } from './gitOps.js';
import type { PlanInput, PlanPort, PlanResult } from './plan.js';
import { MemoryPlanStore, type PlanStore } from './planStore.js';
import { MemoryRunMemory, ticketHash } from './runMemory.js';
import { planForTest } from './devTestKit.js';
import type { PlanCreate } from './planContract.js';
import { createPlannerResolver } from './disputePlanner.js';
import { createDisputeChain } from './disputes.js';
import { emitPhase, bindRun, type RunRecorder } from './progress.js';
import type { GateAnswer } from './gates.js';
import { NO_REVIEWER_NOTE, SELF_REVIEW_MAX_ROUNDS, PipelineSession, pipelineResultText, type PipelineLocalResult, type PipelineSessionDeps, type WriterRequest } from './session.js';
import type { SelfReviewInput, SelfReviewPort, SelfReviewResult } from './selfReview.js';

const BRANCH = 'feature/ABC-123-add-a-thing';

/** A git that is only a list of events: what the working tree holds, and every commit in order. */
function fakeGit(log: string[]) {
  let dirty: string[] = [];
  let commits = 0;
  const git = {
    dirty: (paths: string[]) => (dirty = [...paths]),
    commits: () => commits,
    port: {
      currentBranch: async () => ({ kind: 'branch' as const, name: BRANCH }),
      defaultBranch: async () => 'main',
      statusPaths: async () => [...dirty],
      filesChanged: async () => [...dirty],
      branchDiff: async () => '',
      blockedFiles: async () => [],
      pendingDiff: async () => '',
      commit: async () => {
        commits++;
        log.push('git:commit');
        dirty = [];
        return { ok: true as const, sha: 'abc1234' };
      },
      localBranchExists: async () => true,
      remoteBranchExists: async () => true,
      fetchBranch: async () => ({ ok: true as const }),
      switchTo: async () => ({ ok: true as const }),
      createBranch: async () => ({ ok: true as const }),
      pullFastForward: async () => ({ ok: true as const }),
      diffStat: async () => '',
      remoteUrl: async () => 'origin-url',
      push: async () => {
        log.push('git:push');
        return { ok: true as const };
      },
      changeStat: async () => dirty.map((path, i) => ({ path, added: i + 1, removed: 0 })),
    } as PipelineGitPort,
  };
  return git;
}

interface Rig {
  session: PipelineSession;
  log: string[];
  traces: string[];
  ui: FakeUi;
  recorded: { steps: RunStep[][]; gateFiles: (ChangeFile[] | undefined)[]; progress: StepProgress[][]; worktrees: { repo: string; path: string }[][] };
  writerCalls: DevAgentInput[];
  planCalls: PlanInput[];
  git: ReturnType<typeof fakeGit>;
}

function rig(opts: { skips?: () => SkipSettings; ui?: FakeUi; planner?: PlanPort | 'none'; writer?: PipelineSessionDeps['writer']; publish?: boolean; port?: ReturnType<typeof createApprovalPort>; selfReview?: SelfReviewPort; planStore?: PlanStore; extra?: Partial<PipelineSessionDeps> } = {}): Rig {
  const log: string[] = [];
  const traces: string[] = [];
  const git = fakeGit(log);
  const ui = opts.ui ?? new FakeUi(true);
  const recorded: Rig['recorded'] = { steps: [], gateFiles: [], progress: [], worktrees: [] };
  const record: RunRecorder = {
    steps: (s) => void recorded.steps.push(s),
    worktrees: (w) => void recorded.worktrees.push(w),
    gateFiles: (f) => void recorded.gateFiles.push(f),
    progress: (p) => void recorded.progress.push(p),
  };
  const writerCalls: DevAgentInput[] = [];
  const planCalls: PlanInput[] = [];
  const planner: PlanPort | undefined =
    opts.planner === 'none'
      ? undefined
      : (opts.planner ?? {
          async generate(input): Promise<PlanResult> {
            planCalls.push(input);
            log.push(`plan:${input.instructions ?? 'first'}`);
            return { ok: true, text: `## Files\n- a\n## Approach\n- b${input.instructions ? ` (${input.instructions})` : ''}\n## Criteria mapping\n- c\n## Risks\n- d\n## Test plan\n- e\n`, model: 'opus-test' };
          },
        });
  const engine = {
    async run(input: DevAgentInput): Promise<DevAgentResult> {
      writerCalls.push(input);
      const tests = input.task?.startsWith('The code change is written and approved');
      log.push(tests ? 'writer:tests' : `writer:${input.task ? 'fix' : 'first'}`);
      if (tests) return { kind: 'nothing', message: 'covered' };
      git.dirty(['src/a.ts', 'src/b.ts']);
      return { kind: 'applied', summary: 'Did it.', files: [{ path: 'src/a.ts', added: 1, removed: 0 }, { path: 'src/b.ts', added: 2, removed: 0 }], uncommitted: ['src/a.ts', 'src/b.ts'] };
    },
  };
  const session = new PipelineSession({
    engine,
    git: git.port,
    tickets: { getTicket: async (id) => ({ id, title: 'Add a thing', description: 'Acceptance criteria:\nACC-1: There is a thing.', repo: 'acme/app', labels: [] }) },
    sidecar: {
      async request<T>(method: string): Promise<T> {
        if (method === 'adhoc/branchName') return { branch: BRANCH } as T;
        if (method === 'review/scanSecrets') return { found: false, count: 0, labels: [] } as T;
        if (method === 'devagent/validate') return { status: 'validated', verdicts: [{ acc: 'ACC-1', met: true, reason: 'ok' }] } as T;
        throw new Error(`unscripted ${method}`);
      },
    },
    storagePath: '<storage>',
    ui: opts.port ? opts.port.ui(ui) : ui,
    settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }),
    trace: (l) => (traces.push(l), log.push(`trace:${l}`)),
    root: '/repo',
    record,
    ...(planner ? { plan: planner } : {}),
    ...(opts.planStore ? { planStore: opts.planStore } : {}),
    ...(opts.skips ? { autonomy: { skips: opts.skips } } : {}),
    ...(opts.writer ? { writer: opts.writer } : {}),
    ...(opts.selfReview ? { selfReview: opts.selfReview } : {}),
    checks: {
      runner: { run: async () => ({ code: 0, output: 'ok', timedOut: false, ms: 1 }) },
      root: '/repo',
      commands: async () => ({ test: 'npm test', source: 'the repo profile' }),
      checkout: () => ({ cwd: '/repo', addDirs: [] }),
    },
    // B8c (setup only): `extra` may override the checks (a failing runner), so it comes after them.
    ...(opts.extra ?? {}),
    ...(opts.publish === false
      ? {}
      : {
          publish: {
            cwd: '/repo',
            repo: async () => 'ghe.example.test/acme/app',
            settings: () => ({ prTitle: '[{TICKET}] - {title}', allowWithoutAsking: false }),
            writeFile: async () => undefined,
            gh: {
              async run(_c: string, args: string[]) {
                if (args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
                log.push('gh:pr-create');
                return { code: 0, stdout: 'https://ghe.example.test/acme/app/pull/7\n', stderr: '' };
              },
            },
          },
        }),
  });
  return { session, log, traces, ui, recorded, writerCalls, planCalls, git };
}

const stepLines = (traces: string[]): string[] => traces.filter((l) => l.startsWith('[jobs-devagent] step ')).map((l) => l.slice('[jobs-devagent] step '.length));

// The criteria checklist ends Checks; it is no step of its own
test('the steps, in order: research, planning, development, tests, self-review, checks, commit-push, pr (docs only when a docs step is wired); Validation is asked within Checks', async () => {
  const r = rig();
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.deepEqual(stepLines(r.traces), ['research', 'planning', 'development', 'tests', 'self-review', 'checks', 'commit-push', 'pr']);
  assert.equal(r.ui.confirms.length, 4, 'one question per step: the plan, the validation, commit-and-push, the pull request');
  assert.deepEqual(r.ui.confirms.slice(0, 3).map((q) => q.action), ['plan-approve', 'validate', 'git-commit']);
  assert.match(r.ui.confirms[3]!.title, /open a pull request/);
});

test('NOTHING is committed before the Commit & Push question: the commit comes after it, the push after the commit', async () => {
  const r = rig();
  const seenAtQuestion: number[] = [];
  const base = r.ui.confirm.bind(r.ui);
  r.ui.confirm = async (title, detail, label, meta) => {
    seenAtQuestion.push(r.git.commits());
    return base(title, detail, label, meta);
  };
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered');
  // the plan, the validation and the commit-and-push question were all asked with ZERO commits made
  assert.deepEqual(seenAtQuestion.slice(0, 3), [0, 0, 0]);
  const order = r.log.filter((l) => ['writer:first', 'writer:tests', 'git:commit', 'git:push', 'gh:pr-create'].includes(l));
  assert.deepEqual(order, ['writer:first', 'writer:tests', 'git:commit', 'git:push', 'gh:pr-create']);
});

test('the run records its milestones when it starts; a skipped question that still works is `auto`; Validation is no milestone (it ends Checks)', async () => {
  const all = rig();
  await all.session.run({ ticketKey: 'ABC-123' });
  assert.deepEqual(all.recorded.steps[0]!.map((s) => s.id), ['research', 'planning', 'development', 'tests', 'self-review', 'checks', 'docs', 'commit-push', 'pr']);
  assert.ok(all.recorded.steps[0]!.every((s) => s.auto === undefined));

  const skips: SkipSettings = { planning: true, validation: true, docs: true, commitPush: true, pr: true, reviews: false, decisions: false, openOnClick: false };
  const auto = rig({ skips: () => skips });
  await auto.session.run({ ticketKey: 'ABC-123' });
  const steps = auto.recorded.steps[0]!;
  assert.deepEqual(steps.map((s) => s.id), ['research', 'planning', 'development', 'tests', 'self-review', 'checks', 'docs', 'commit-push', 'pr']);
  assert.deepEqual(steps.filter((s) => s.auto).map((s) => s.id), ['planning', 'docs', 'commit-push', 'pr'], 'these still work, their question is skipped');
});

test('a toggle in the middle of a run does NOT reshape the recorded steps (they are fixed when the run starts)', async () => {
  let skips: SkipSettings = { ...NONE_SKIPPED };
  const r = rig({ skips: () => skips });
  const orig = r.ui.confirm.bind(r.ui);
  r.ui.confirm = async (t, d, l, m) => {
    skips = { planning: true, validation: true, docs: true, commitPush: true, pr: true, reviews: false, decisions: false, openOnClick: false }; // the person flips everything on during the run
    return orig(t, d, l, m);
  };
  await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(r.recorded.steps.length, 1, 'recorded once, at the start');
  assert.equal(r.recorded.steps[0]!.length, 9);
  assert.ok(r.recorded.steps[0]!.every((s) => s.auto === undefined));
});

test('the validation question carries the +/- files (gateFiles) while it is pending, and clears them once answered', async () => {
  const r = rig();
  const at: (ChangeFile[] | undefined)[] = [];
  const orig = r.ui.confirm.bind(r.ui);
  r.ui.confirm = async (t, d, l, m) => {
    if (m?.action === 'validate') at.push(r.recorded.gateFiles.at(-1));
    return orig(t, d, l, m);
  };
  await r.session.run({ ticketKey: 'ABC-123' });
  assert.deepEqual(at[0], [{ path: 'src/a.ts', added: 1, removed: 0 }, { path: 'src/b.ts', added: 2, removed: 0 }]);
  assert.equal(r.recorded.gateFiles.filter((f) => f !== undefined).length, 2, 'validation and commit-and-push each filled them');
  assert.equal(r.recorded.gateFiles.at(-1), undefined, 'cleared after the last question');
});

test('a code revise at Validation goes back to Development with the instructions, then Validation is asked again; the bar goes back by the explicit line only', async () => {
  const ui = new FakeUi(true);
  let validations = 0;
  const base = ui.confirm.bind(ui);
  const answers: Record<string, unknown> = {};
  void answers;
  const r = rig({ ui });
  // The plain UI cannot revise; use a gate-aware UI for the validation question.
  const gateUi = Object.assign(Object.create(ui), {
    confirm: base,
    confirmGate: async (_t: string, _d: string, _l: string, meta: { action: string }) => {
      if (meta.action === 'validate' && ++validations === 1) return { action: 'revise' as const, instructions: 'rename the helper' };
      return { action: 'approve' as const };
    },
  });
  const session = new PipelineSession({ ...(r.session as unknown as { deps: PipelineSessionDeps }).deps, ui: gateUi });
  const out = await session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.equal(validations, 2, 'asked again');
  assert.ok(r.writerCalls.some((c) => c.task === 'rename the helper'), 'the instructions reached the writer');
  assert.ok(r.traces.includes('[jobs-devagent] pipeline sent back for a revision'), 'the exact line the ledger resets on');
});

test('a plan revise goes back to the PLANNER (with the instructions and the previous plan); nothing is written until a plan is approved', async () => {
  const ui = new FakeUi(true);
  let plans = 0;
  const r = rig({ ui });
  const writesAtPlan: number[] = [];
  const gateUi = Object.assign(Object.create(ui), {
    confirm: ui.confirm.bind(ui),
    confirmGate: async (_t: string, _d: string, _l: string, meta: { action: string }) => {
      if (meta.action === 'plan-approve') {
        writesAtPlan.push(r.writerCalls.length);
        if (++plans === 1) return { action: 'revise' as const, instructions: 'also cover the empty case' };
      }
      return { action: 'approve' as const };
    },
  });
  const session = new PipelineSession({ ...(r.session as unknown as { deps: PipelineSessionDeps }).deps, ui: gateUi });
  const out = await session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered');
  assert.deepEqual(writesAtPlan, [0, 0], 'the writer had not run at either plan question');
  assert.equal(r.planCalls.length, 2);
  assert.equal(r.planCalls[1]!.instructions, 'also cover the empty case');
  assert.match(r.planCalls[1]!.previous ?? '', /## Files/);
  assert.ok(r.traces.includes('[jobs-devagent] pipeline plan sent back for a revision'));
  // the approved (second) plan is what the writer was given
  assert.match(r.writerCalls[0]!.plan ?? '', /also cover the empty case/);
});

test('a declined plan writes nothing and ends the run; with no planner wired the plan is assembled from the ticket and the question is still asked', async () => {
  const declined = rig({ ui: Object.assign(new FakeUi(true), { by: { 'plan-approve': false } }) });
  const out = await declined.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'uncommitted');
  assert.equal(declined.writerCalls.length, 0);

  const none = rig({ planner: 'none' });
  assert.equal((await none.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
  assert.equal(none.ui.asked('plan-approve').length, 1);
  assert.match(none.ui.asked('plan-approve')[0]!.detail, /No planner model is wired/);
  assert.match(none.writerCalls[0]!.plan ?? '', /## Files/);
});

test('a planner that fails falls back to the assembled plan with a trace line (never a stop)', async () => {
  const r = rig({ planner: { generate: async () => ({ ok: false, reason: 'the model said no' }) } });
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered');
  assert.ok(r.traces.some((l) => /plan: the planner did not answer \(the model said no\)/.test(l)));
  assert.match(r.ui.asked('plan-approve')[0]!.detail, /planner model did not answer/);
});

test('autonomy per gate: a skipped planning gate is answered by the port, logged to Activity, and the OTHER gates still ask', async () => {
  const skips: SkipSettings = { ...NONE_SKIPPED, planning: true };
  const asked: string[] = [];
  const traces: string[] = [];
  const port = createApprovalPort({
    ask: async (title) => (asked.push(title), true),
    autonomous: () => false,
    autonomousFor: (action) => skipsAction(skips, action),
    allowPushAndPr: () => false,
    trace: (l) => traces.push(l),
  });
  const r = rig({ port, skips: () => skips });
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered');
  assert.ok(!asked.some((t) => /approve the plan/.test(t)), 'the plan was not asked');
  assert.ok(asked.some((t) => /validate the acceptance criteria/.test(t)) && asked.some((t) => /commit and push/.test(t)), 'validation and commit-and-push still ask');
  assert.ok(r.traces.includes('[jobs-devagent] autonomous: Planning auto-approved (autonomous)'), 'the Activity line');
  assert.equal(port.decisions().filter((d) => d.action === 'plan-approve').length, 1, 'the accountable record is kept');
  assert.ok(traces.some((l) => /plan-approve autonomous/.test(l)));
});

test('With automatic validation on, every criterion proven goes on by itself; an unproven one is weighed: escalated, it is asked; continued, it is named in the PR on the developer', async () => {
  const skips: SkipSettings = { ...NONE_SKIPPED, validation: true };
  const portOf = (asked: { title: string; detail: string }[]) =>
    createApprovalPort({ ask: async (title, detail) => (asked.push({ title, detail: detail ?? '' }), true), autonomous: () => false, autonomousFor: (action) => skipsAction(skips, action), allowPushAndPr: () => false });
  const proven: { title: string; detail: string }[] = [];
  const all = rig({ port: portOf(proven), skips: () => skips });
  assert.equal((await all.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
  assert.ok(!proven.some((q) => /validate the acceptance criteria/.test(q.title)), 'every criterion proven: not asked');
  // the checker could not run: ACC-1 is not proven
  const unproven = { request: async <T,>(method: string): Promise<T> => (method === 'adhoc/branchName' ? ({ branch: BRANCH } as T) : method === 'review/scanSecrets' ? ({ found: false, count: 0, labels: [] } as T) : method === 'devagent/validate' ? ({ status: 'refused', message: 'no model' } as T) : (undefined as T)) };
  const weigh = (decision: string) => ({ testingAgent: { ask: { ask: async () => ({ text: JSON.stringify({ decision, why: decision === 'continue' ? 'the unit test exercises it' : 'it is UI behaviour' }) }), scan: async () => false }, instructions: async () => 'x' } });
  const escalated: { title: string; detail: string }[] = [];
  const e = rig({ port: portOf(escalated), skips: () => skips, extra: { sidecar: unproven, ...weigh('escalate') } });
  await e.session.run({ ticketKey: 'ABC-123' });
  const v = escalated.find((q) => /validate the acceptance criteria of ABC-123/.test(q.title));
  assert.ok(v, 'escalated: asked');
  assert.match(v.detail, /\*\*Why you are asked:\*\* automatic validation is on, and the agent weighing it escalated: it is UI behaviour/);
  assert.match(v.detail, /## Test it by hand\nThe change: Did it\.\nThe goal: Add a thing\n- \*\*ACC-1\*\*/);
  const goes: { title: string; detail: string }[] = [];
  const c = rig({ port: portOf(goes), skips: () => skips, extra: { sidecar: unproven, ...weigh('continue') } });
  await c.session.run({ ticketKey: 'ABC-123' });
  assert.ok(!goes.some((q) => /validate the acceptance criteria/.test(q.title)), 'continued: not asked');
  assert.ok(c.traces.some((l) => /accountable: ACC-1 not verified: automatic validation, switched on by the developer, let it through \(the agent weighed: the unit test exercises it\)\. The developer is accountable for it\./.test(l)), c.traces.join('\n'));
});

test('Flow: a criterion nothing proved goes on to its pull request without a question or a model call; outside Flow it asks; one found not met still asks', async () => {
  const skips: SkipSettings = { ...ALL_SKIPPED };
  const sidecarOf = (validate: unknown) => ({ request: async <T,>(method: string): Promise<T> => (method === 'adhoc/branchName' ? ({ branch: BRANCH } as T) : method === 'review/scanSecrets' ? ({ found: false, count: 0, labels: [] } as T) : method === 'devagent/validate' ? (validate as T) : Promise.reject(new Error(method))) });
  const run = async (flow: boolean, validate: unknown) => {
    const asked: string[] = [];
    let weighed = 0;
    const port = createApprovalPort({ ask: async (title) => (asked.push(title), true), autonomous: () => false, autonomousFor: (action) => skipsAction(skips, action), allowPushAndPr: () => false });
    const testingAgent = { ask: { ask: async (p: unknown) => (/decision/.test(JSON.stringify(p)) ? weighed++ : 0, { text: JSON.stringify({ decision: 'escalate', why: 'it is UI behaviour' }) }), scan: async () => false }, instructions: async () => undefined };
    const r = rig({ port, extra: { sidecar: sidecarOf(validate), testingAgent, autonomy: { skips: () => skips, flow: () => flow } } });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    return { asked, weighed, out, traces: r.traces };
  };
  const notRun = { status: 'unavailable', message: 'no model' };
  const on = await run(true, notRun);
  assert.deepEqual(on.asked, [], 'Flow asks nothing');
  assert.equal(on.out.kind, 'delivered');
  assert.match(JSON.stringify(on.out), /ACC-1 was not validated/, 'and what nothing proved is still said');
  assert.ok(on.traces.some((l) => /accountable: ACC-1 not verified: automatic validation, switched on by the developer, let it through \(Flow\)/.test(l)));
  const off = await run(false, notRun);
  assert.ok(off.asked.some((t) => /validate the acceptance criteria/.test(t)), 'outside Flow the same change asks');
  assert.ok(off.weighed > on.weighed, 'and Flow spent no model call on weighing it');
  // the checker read the code and found the criterion NOT met: Flow sends it back by itself and, when that does not help, it is the person's
  const unmet = await run(true, { status: 'validated', verdicts: [{ acc: 'ACC-1', met: false, reason: 'the button is missing' }] });
  assert.ok(unmet.asked.length > 0, 'a criterion that is not met still reaches the person');
  assert.notEqual(unmet.out.kind, 'committed');
});

test('Proceed anyway lets the unproven criteria through unverified, on the developer, named in the PR', async () => {
  const unproven = { request: async <T,>(method: string): Promise<T> => (method === 'adhoc/branchName' ? ({ branch: BRANCH } as T) : method === 'review/scanSecrets' ? ({ found: false, count: 0, labels: [] } as T) : method === 'devagent/validate' ? ({ status: 'refused', message: 'no model' } as T) : (undefined as T)) };
  const ui = Object.assign(new FakeUi(true), { confirmGate: async (_t: string, _d: string, _l: string, meta: { action: string }) => (meta.action === 'validate' ? { action: 'approve' as const, accountable: true as const } : { action: 'approve' as const }) });
  const r = rig({ ui, extra: { sidecar: unproven } });
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.match(JSON.stringify(out), /ACC-1 was not validated/);
  assert.match(r.recorded.progress.at(-1)!.find((p) => p.step === 'checks')!.phases.find((p) => p.id === 'checklist')!.detail ?? '', /^0 of 1 validated \(you proceeded without the rest\)/);
  assert.ok(r.traces.some((l) => /accountable: ACC-1 not verified: the developer chose "Proceed anyway, unverified"\. The developer is accountable for it\./.test(l)));
});

//the agent's probes run through the policy in the worktree, what it found reaches the criteria checker, and the card says it improvised
test('The Testing agent probes what the suites did not prove; its findings reach the checker, and the question says testing took more effort', async () => {
  const validated: string[] = [];
  const unproven = { request: async <T,>(method: string, params?: unknown): Promise<T> => (method === 'adhoc/branchName' ? ({ branch: BRANCH } as T) : method === 'review/scanSecrets' ? ({ found: false, count: 0, labels: [] } as T) : method === 'devagent/validate' ? (validated.push(JSON.stringify(params)), { status: 'refused', message: 'no model' } as T) : (undefined as T)) };
  const ran: string[] = [];
  const answers = [
    JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'probe', how: 'start it and read it', commands: ['curl -s http://localhost:3000/thing', 'git push'], manual: 'open /thing' }] }),
    JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'proven', how: 'curl showed the thing' }] }),
  ];
  const testingAgent = { ask: { ask: async () => ({ text: answers.shift() ?? '{}', model: 'sonnet-test' }), scan: async () => false }, instructions: async () => 'test it' };
  const checks = {
    runner: { run: async (c: string) => (ran.push(c), { code: 0, output: 'the thing', timedOut: false, ms: 1 }) },
    root: '/repo',
    commands: async () => ({ test: 'npm test', source: 'the repo profile' }),
    checkout: () => ({ cwd: '/repo', addDirs: [] }),
  };
  const r = rig({ extra: { sidecar: unproven, testingAgent, checks } });
  await r.session.run({ ticketKey: 'ABC-123' });
  assert.ok(ran.includes('curl -s http://localhost:3000/thing'), ran.join(', '));
  assert.ok(!ran.includes('git push'), 'the policy refused it');
  assert.ok(r.traces.some((l) => /testing agent: `git push` was refused/.test(l)));
  const tests = r.recorded.progress.at(-1)!.find((p) => p.step === 'tests')!.phases;
  assert.match(tests.find((p) => p.id === 'agent')!.detail ?? '', /^1 proven, 0 not, 0 cannot be tested here; ran 1 command\(s\) · sonnet-test$/);
  assert.ok(validated.some((v) => /The Testing agent \(it ran these on this change and read their output\)/.test(v) && /ACC-1: proven: curl showed the thing/.test(v)), 'the checker reads what the agent found');
  assert.match(r.ui.asked('validate')[0]!.detail, /Testing took more effort than usual: no end-to-end suite J\.O\.B\.S could run proves these criteria, so the Testing agent improvised on this machine/);
});

test('The Testing agent gets the strategies that work here, adapts after a wall, and the question says what it tried before asking you', async () => {
  const unproven = { request: async <T,>(method: string): Promise<T> => (method === 'adhoc/branchName' ? ({ branch: BRANCH } as T) : method === 'review/scanSecrets' ? ({ found: false, count: 0, labels: [] } as T) : method === 'devagent/validate' ? ({ status: 'refused', message: 'no model' } as T) : (undefined as T)) };
  const prompts: string[] = [];
  const answers = [
    JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'probe', approach: 'compose stack', how: 'start it', commands: ['docker compose up -d'], manual: 'open the app' }] }),
    JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'cannot', how: 'Cannot connect to the Docker daemon' }] }),
    JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'probe', approach: 'targeted test', how: 'run it', commands: ['npx --no-install jest --runTestsByPath src/a.test.ts'] }] }),
    JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'cannot', how: 'the test does not exercise the thing' }] }),
    'no plan',
  ];
  const testingAgent = { ask: { ask: async (p: string) => (prompts.push(p), { text: answers.shift() ?? '' }), scan: async () => false }, instructions: async () => 'test it' };
  const testing: TestingPort = {
    prepare: async () => ({ notes: [], stop: () => undefined }),
    collect: async () => [],
    level: async () => undefined,
    handValidated: async () => undefined,
    keep: async () => undefined,
    strategies: async () => ({ ready: ['sandbox: The repository\'s own compose stack', 'targeted: The targeted unit test'], blocked: ['render: Template lint; blocked: cfn-lint (not installed)'] }),
  };
  const checks = {
    runner: { run: async (c: string) => ({ code: c.startsWith('docker') ? 1 : 0, output: c.startsWith('docker') ? 'Cannot connect to the Docker daemon' : 'PASS', timedOut: false, ms: 1 }) },
    root: '/repo',
    commands: async () => ({ test: 'npm test', source: 'the repo profile' }),
    checkout: () => ({ cwd: '/repo', addDirs: [] }),
  };
  const r = rig({ extra: { sidecar: unproven, testingAgent, testing, checks } });
  await r.session.run({ ticketKey: 'ABC-123' });
  assert.match(prompts[0]!, /## Strategies that work on this machine[\s\S]*compose stack[\s\S]*## Strategies a missing tool blocks here[\s\S]*cfn-lint \(not installed\)/);
  assert.match(prompts[2]!, /## Attempt 2: the criteria still open: ACC-1/);
  assert.ok(r.traces.some((l) => /testing agent: attempt 2: ACC-1: targeted test \(ran 1\)/.test(l)), r.traces.filter((l) => /testing agent/.test(l)).join('\n'));
  const detail = r.ui.asked('validate')[0]!.detail;
  assert.match(detail, /What J\.O\.B\.S tried before asking you:\n- ACC-1: inconclusive after 2 attempts \(compose stack: `docker compose up -d`; targeted test: `npx --no-install jest --runTestsByPath src\/a\.test\.ts`\): the test does not exercise the thing/);
  assert.match(detail, /- \*\*ACC-1\*\*: open the app/);
});

// Validation can be asked again after a send-back; the later answer is the record, never both
test('A second Validation replaces the first one\'s accountability: validated the second time, nothing is on the developer', async () => {
  // the checker cannot run on the first change; it proves ACC-1 on the revised one
  let pushes = 0;
  const unproven = { request: async <T,>(method: string): Promise<T> => (method === 'adhoc/branchName' ? ({ branch: BRANCH } as T) : method === 'review/scanSecrets' ? ({ found: false, count: 0, labels: [] } as T) : method === 'devagent/validate' ? ((pushes > 0 ? { status: 'validated', verdicts: [{ acc: 'ACC-1', met: true, reason: 'r' }] } : { status: 'refused', message: 'no model' }) as T) : (undefined as T)) };
  let validations = 0;
  const ui = Object.assign(new FakeUi(true), {
    confirmGate: async (_t: string, _d: string, _l: string, meta: { action: string }) => {
      if (meta.action === 'validate') return validations++ === 0 ? { action: 'approve' as const, accountable: true as const } : { action: 'approve-subset' as const, repos: ['ACC-1'] };
      if (meta.action === 'git-commit' && pushes++ === 0) return { action: 'revise' as const, instructions: 'rename it' };
      return { action: 'approve' as const };
    },
  });
  const written: string[] = [];
  const publish = {
    cwd: '/repo',
    repo: async () => 'ghe.example.test/acme/app',
    settings: () => ({ prTitle: '[{TICKET}] - {title}', allowWithoutAsking: false }),
    writeFile: async () => undefined,
    gh: { run: async (_c: string, args: string[]) => (args.includes('--body') && written.push(args[args.indexOf('--body') + 1]!), args[1] === 'list' ? { code: 0, stdout: '[]', stderr: '' } : { code: 0, stdout: 'https://ghe.example.test/acme/app/pull/7\n', stderr: '' }) },
  };
  const r = rig({ ui, publish: false, extra: { sidecar: unproven, publish } });
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(validations, 2, r.traces.join('\n'));
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.ok(written.some((t) => /## Acceptance criteria/.test(t)), 'the PR body was written');
  assert.ok(!written.some((t) => /## Accountability/.test(t)), 'the first pass\'s "Proceed anyway" is not in the PR');
  assert.equal(r.traces.filter((l) => /validation: accountable:/.test(l)).length, 1, 'only the first pass named it');
  assert.match(r.recorded.progress.at(-1)!.find((p) => p.step === 'checks')!.phases.find((p) => p.id === 'checklist')!.detail ?? '', /^1 of 1 validated by you$/);
});

test('The checklist\'s ticks are the person\'s word on each criterion; one left unticked goes on not verified; a plain yes keeps only what the tests proved', async () => {
  const gate = (pick: GateAnswer) => Object.assign(new FakeUi(true), { confirmGate: async (_t: string, _d: string, _l: string, meta: { action: string; gate?: { checklist?: { id: string }[] } }) => (meta.action === 'validate' ? pick : { action: 'approve' as const }) });
  const unticked = rig({ ui: gate({ action: 'approve-subset', repos: ['ACC-9'] }) });
  const o1 = await unticked.session.run({ ticketKey: 'ABC-123' });
  assert.match(JSON.stringify(o1), /ACC-1 was not validated \(you unticked it, though the tests proved it\)/, 'the person unticked a criterion: not verified');
  const plain = rig({ ui: gate({ action: 'approve' }) });
  const o2 = await plain.session.run({ ticketKey: 'ABC-123' });
  assert.equal(o2.kind, 'delivered');
  assert.doesNotMatch(JSON.stringify(o2), /not validated/, 'the person\'s plain yes validates every criterion');
  assert.match(plain.recorded.progress.at(-1)!.find((p) => p.step === 'checks')!.phases.find((p) => p.id === 'checklist')!.detail ?? '', /^1 of 1 validated by you$/);
  const auto = rig({ ui: gate({ action: 'approve', auto: 'autonomous' }) });
  await auto.session.run({ ticketKey: 'ABC-123' });
  assert.match(auto.recorded.progress.at(-1)!.find((p) => p.step === 'checks')!.phases.find((p) => p.id === 'checklist')!.detail ?? '', /^1 of 1 validated \(proven by the tests\)$/, 'autonomy keeps only what the tests proved');
});

// The card names the repo's level from the testing scan, how to check it by hand, what hand validation cost
// this week; the person's own yes is counted toward the one offer to add an agentic E2E setup (an answer by autonomy never is).
test('/8: a criterion not proven gets the steps to test it by hand on the checklist, with how the team checks it; a validation by hand is counted', async () => {
  const hand: { repos: readonly (string | undefined)[]; key: string }[] = [];
  const testing: TestingPort = {
    prepare: async () => ({ notes: [], stop: () => undefined }),
    collect: async () => [],
    level: async () => ({ level: 1, repo: 'acme/app', manual: 'log in as qa@acme on the stage app' }),
    handValidated: async (repos, key) => void hand.push({ repos, key }),
    keep: async () => undefined,
  };
  const unproven = { request: async <T,>(method: string): Promise<T> => (method === 'adhoc/branchName' ? ({ branch: BRANCH } as T) : method === 'review/scanSecrets' ? ({ found: false, count: 0, labels: [] } as T) : method === 'devagent/validate' ? ({ status: 'refused', message: 'no model' } as T) : (undefined as T)) };
  const r = rig({ extra: { testing, sidecar: unproven } });
  await r.session.run({ ticketKey: 'ABC-123' });
  const v = r.ui.asked('validate')[0]!.detail;
  assert.match(v, /## Test it by hand\n[\s\S]*How the team checks it: log in as qa@acme on the stage app\n"Test manually" opens a terminal on the run's worktree\./);
  assert.deepEqual(hand, [{ repos: [undefined], key: 'ABC-123' }]);
});

test('the repo choice, a guarded question and merge are never answered autonomously, whatever is switched on', async () => {
  const all: SkipSettings = { planning: true, validation: true, docs: true, commitPush: true, pr: true, reviews: true, decisions: true, openOnClick: true };
  const asked: string[] = [];
  const port = createApprovalPort({ ask: async (t) => (asked.push(t), true), autonomous: () => true, autonomousFor: (a) => skipsAction(all, a), allowPushAndPr: () => false });
  assert.equal((await port.request({ action: 'choose-repo', title: 'which repo', detail: '', label: 'ok' })).how, 'asked');
  assert.equal((await port.request({ action: 'validate', title: 'secrets', detail: '', label: 'ok', guard: 'probable secrets' })).how, 'asked');
  assert.equal((await port.request({ action: 'merge' as never, title: 'merge', detail: '', label: 'ok' })).how, 'refused');
  assert.equal((await port.request({ action: 'clear-checkout', title: 'clear', detail: '', label: 'ok', guard: 'discards your uncommitted changes' })).how, 'asked');
  assert.equal((await port.request({ action: 'plan-approve', title: 'plan', detail: '', label: 'ok' })).how, 'autonomous');
});

test('M4 seam: Development and Tests both go through the ONE writer function (`deps.writer`); `single` is the default engine run', async () => {
  const seen: { step: string; hasPlan: boolean }[] = [];
  const r = rig({
    writer: async (req: WriterRequest) => {
      seen.push({ step: req.step, hasPlan: Boolean(req.extra.plan) });
      return req.single();
    },
  });
  await r.session.run({ ticketKey: 'ABC-123' });
  assert.deepEqual(seen, [{ step: 'development', hasPlan: true }, { step: 'tests', hasPlan: true }]);
  assert.equal(r.writerCalls.length, 2, 'the default single() still reached the engine');
});

test('M4 seam: scoped is one engine run with an item task and files (the team Sonnet writers), through the same path as single', async () => {
  const r = rig({
    writer: async (req: WriterRequest) => (req.step === 'development' ? req.scoped({ task: 'ITEM TASK', files: ['src/only.ts'] }) : req.single()),
  });
  await r.session.run({ ticketKey: 'ABC-123' });
  const first = r.writerCalls[0]!;
  assert.equal(first.task, 'ITEM TASK');
  assert.deepEqual(first.files, ['src/only.ts']);
  assert.equal(first.applyApproved, true);
  assert.ok(first.plan, 'the approved plan still travels with a scoped run');
});

test('M4 seam: emitPhase upserts a phase into the run\'s progress and logs a timestamped Activity line only when it finishes or fails', () => {
  const progress: StepProgress[][] = [];
  const lines: string[] = [];
  const unbind = bindRun('run-1', { steps() {}, worktrees() {}, gateFiles() {}, progress: (p) => void progress.push(p) }, (l) => lines.push(l), () => new Date('2026-10-21T09:05:07Z'));
  emitPhase('run-1', 'checks', { id: 'typecheck', label: 'Typecheck', status: 'running' });
  assert.deepEqual(lines, [], 'a running phase is not an Activity line');
  emitPhase('run-1', 'checks', { id: 'typecheck', label: 'Typecheck', status: 'done', detail: 'npm run build' });
  emitPhase('run-1', 'checks', { id: 'test:api', label: 'Tests', repo: 'api', status: 'failed', detail: 'exit 1' });
  assert.equal(progress.at(-1)![0]!.phases.length, 2, 'the same id updated, a new id appended');
  assert.equal(progress.at(-1)![0]!.phases[0]!.status, 'done');
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^\[jobs-devagent\] phase checks: Typecheck done: npm run build \(\d\d:\d\d:\d\d\)$/);
  assert.match(lines[1]!, /phase checks: Tests \(api\) failed: exit 1/);
  unbind();
  emitPhase('run-1', 'checks', { id: 'x', label: 'x', status: 'done' }); // unbound: a no-op, never a throw
  assert.equal(lines.length, 2);
});

test('the checks and the commit report their phases through emitPhase (per command, per repo)', async () => {
  const r = rig();
  await r.session.run({ ticketKey: 'ABC-123' });
  const last = r.recorded.progress.at(-1)!;
  const by = (step: string): string[] => last.find((p) => p.step === step)?.phases.map((p) => `${p.id}:${p.status}`) ?? [];
  assert.ok(by('checks').some((x) => /^check::0:done$/.test(x)), by('checks').join(','));
  assert.ok(by('checks').includes('checker:done'));
  assert.ok(by('commit-push').some((x) => x.startsWith('commit:') && x.endsWith(':done')));
  assert.ok(by('commit-push').includes('push:done'));
  assert.ok(by('pr').includes('open-pr:done'));
});

test('a hook that rejects the commit goes back to Development (bounded), then the commit is tried again without asking the same question twice', async () => {
  const log: string[] = [];
  const r = rig();
  void log;
  let rejects = 1;
  const real = r.git.port.commit.bind(r.git.port);
  r.git.port.commit = async (m: string) => {
    if (rejects-- > 0) return { ok: false as const, message: 'pre-commit: lint failed' };
    return real(m);
  };
  const out: PipelineLocalResult = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.equal(r.ui.asked('git-commit').length, 1, 'the person approved once; the hook fix did not re-ask');
  assert.ok(r.writerCalls.some((c) => c.task?.includes('commit hook rejected')), 'the hook message went back to the writer');
});

test('(field case): notes given WITH a plan approval are kept: the writer gets them inside the approved plan (they were dropped)', async () => {
  const ui = new FakeUi(true);
  const r = rig({ ui });
  const gateUi = Object.assign(Object.create(ui), {
    confirm: ui.confirm.bind(ui),
    confirmGate: async (_t: string, _d: string, _l: string, meta: { action: string }) =>
      meta.action === 'plan-approve' ? { action: 'approve' as const, notes: 'keep every edit inside the one repo' } : { action: 'approve' as const },
  });
  const session = new PipelineSession({ ...(r.session as unknown as { deps: PipelineSessionDeps }).deps, ui: gateUi });
  const out = await session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered');
  assert.equal(r.planCalls.length, 1, 'an approval with notes is not a revise: no new plan');
  assert.match(r.writerCalls[0]!.plan ?? '', /## Files[\s\S]*## Notes from the person[^\n]*\nkeep every edit inside the one repo/);
  assert.ok(r.traces.some((l) => /planning: approved with your notes/.test(l)));
});

// ----Self-Review, J.O.B.S checks its own change before the person validates it ----

/** A reviewer that answers from a script, one entry per review (the last one repeats), and keeps what it was given. */
function reviewer(script: (SelfReviewResult | Error)[]): SelfReviewPort & { calls: SelfReviewInput[] } {
  const calls: SelfReviewInput[] = [];
  return {
    calls,
    async review(input) {
      calls.push(input);
      const next = script[Math.min(calls.length - 1, script.length - 1)]!;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}
const PASS_MINOR: SelfReviewResult = { ok: true, verdict: 'pass', findings: [{ severity: 'minor', file: 'src/a.ts', line: 3, problem: 'the name is vague', fix: 'call it thingCount' }], criteria: [{ n: 1, met: true }], model: 'opus-test' };
const BLOCKING: SelfReviewResult = { ok: true, verdict: 'fix', findings: [{ severity: 'blocking', file: 'src/b.ts', line: 9, problem: 'the empty list throws', fix: 'return 0 for an empty list' }], criteria: [{ n: 1, met: false, note: 'no thing for an empty list' }], model: 'opus-test' };

test('Self-Review passes: it reads the diff against the plan and the criteria, then Validation shows its summary (criteria, minor findings)', async () => {
  const sr = reviewer([PASS_MINOR]);
  const r = rig({ selfReview: sr });
  r.git.port.pendingDiff = async () => 'diff --git a/src/a.ts b/src/a.ts\n+export const n = 1;';
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  // The tests run first, then Self-Review reads the change with what they proved
  // Tests, then Self-Review (the code and its tests), then Checks (which ends with the criteria checklist)
  assert.deepEqual(stepLines(r.traces).slice(2, 7), ['development', 'tests', 'self-review', 'checks', 'commit-push']);
  assert.equal(sr.calls.length, 1);
  const got = sr.calls[0]!;
  assert.match(got.plan, /## Files/);
  assert.ok(got.criteria.some((c) => /There is a thing/.test(c)), got.criteria.join('|'));
  assert.match(got.diff, /export const n = 1/);
  assert.deepEqual(got.files, ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(r.log.filter((l) => l.startsWith('writer:')), ['writer:first', 'writer:tests'], 'a pass sends nothing back');
  const v = r.ui.asked('validate')[0]!.detail;
  assert.match(v, /Self-Review \(round 1 by opus-test\): passed\./);
  // Self-Review judges no criterion; Validation's checklist says what proved each one
  assert.doesNotMatch(v, /Criteria: \d+ of \d+ met\./);
  assert.match(v, /## The criteria\n\n- ✓ \*\*ACC-1\*\* There is a thing\.\n  proven: /);
  assert.match(v, /Minor findings \(not fixed\):\n- \[minor\] src\/a\.ts:3: the name is vague \(fix: call it thingCount\)/);
  const phases = r.recorded.progress.at(-1)!.find((p) => p.step === 'self-review')!.phases;
  // The minor findings are listed, not only counted
  assert.deepEqual(phases.map((p) => [p.status, p.detail]), [['done', 'passed, 1 minor finding(s) · opus-test\nNot fixed, worth a look:\n- [minor] src/a.ts:3: the name is vague (fix: call it thingCount)']]);
});

test('Self-Review with blocking findings sends the change back to Development with them as the task, then reviews it again before Validation', async () => {
  const sr = reviewer([BLOCKING, PASS_MINOR]);
  const r = rig({ selfReview: sr });
  r.git.port.pendingDiff = async () => 'diff --git a/src/a.ts b/src/a.ts\n+export const n = 1;';
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.deepEqual(stepLines(r.traces).slice(2, 9), ['development', 'tests', 'self-review', 'development', 'tests', 'self-review', 'checks'], 'every Development round runs the tests again before the review');
  assert.equal(sr.calls.length, 2);
  const fix = r.writerCalls[2]!.task ?? ''; // [0] Development, [1] Tests, [2] the review's fix round
  assert.match(fix, /1\. \[blocking\] src\/b\.ts:9: the empty list throws \(fix: return 0 for an empty list\)/);
  assert.ok(r.traces.includes('[jobs-devagent] self-review sent the change back to Development'), 'the exact line the bar goes back on');
  assert.equal(r.ui.asked('validate').length, 1, 'the person is asked once, after the second review');
  assert.match(r.ui.asked('validate')[0]!.detail, /Self-Review \(round 2 by opus-test\): passed/);
  const phases = r.recorded.progress.at(-1)!.find((p) => p.step === 'self-review')!.phases;
  assert.deepEqual(phases.map((p) => [p.id, p.status]), [['review:1', 'redone'], ['review:2', 'done']], 'round 1 was superseded by round 2');
});

// B5a M3: the loop runs to 0 blocking findings.a loop that cannot settle (no progress, undo,
// the backstop) goes on to Validation with the open findings listed for the person; only the credit cap still stops at Needs you.
const stoppedAtNeedsYou = (out: PipelineLocalResult): string => {
  assert.equal(out.kind, 'uncommitted', JSON.stringify(out));
  const reason = (out as { reason: string }).reason;
  assert.match(reason, /Self-Review stopped \(Needs you\)/);
  return reason;
};
const leftOpen = (r: { ui: { asked(a: string): { detail: string }[] } }, out: PipelineLocalResult): string => {
  assert.notEqual(out.kind, 'uncommitted', JSON.stringify(out));
  // The findings are the person's at Self-Review's own question, before the run goes on (round 4: to the checks)
  const v = r.ui.asked('review-open')[0]?.detail ?? '';
  assert.match(v, /Self-Review left \d+ finding\(s\) open after round \d+ .*you judge them before the run goes on to the checks\./);
  assert.match(v, /## Open findings\n\n- \[blocking\]/);
  return v;
};
const distinct = (n: number): SelfReviewResult[] => Array.from({ length: n }, (_, i) => ({ ok: true as const, verdict: 'fix' as const, findings: [{ severity: 'blocking' as const, file: `src/f${i}.ts`, line: 10 + i * 20, problem: `round ${i} problem about ${['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf'][i]} handling`, fix: `fix number ${i}` }], criteria: [{ n: 1, met: false }], model: 'opus-test' }));

test('M3 stop (a) no progress: the same blocking finding back after a fix round ends the loop; 2.5.5: the run goes on to Validation with it listed for the person', async () => {
  const sr = reviewer([BLOCKING]);
  const r = rig({ selfReview: sr });
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.match(leftOpen(r, out), /no progress: the same blocking finding came back after a fix round/);
  assert.equal(sr.calls.length, 2, 'one review, one fix round, one review');
  assert.equal(r.ui.asked('validate').length, 1, 'the person judges it at Validation');
});

test('M3 stop (a, 13.4) undo: a round whose finding asks for the code the previous fix removed ends the loop; 2.5.5: on to Validation with it listed', async () => {
  const GUARD = '+  if (items.length === 0) return 0;';
  const WITH = ['diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1,2 @@', GUARD, ' keep'].join('\n');
  const WITHOUT = ['diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', ' keep'].join('\n');
  const sr = reviewer([
    { ok: true, verdict: 'fix', findings: [{ severity: 'blocking', file: 'src/a.ts', line: 1, problem: 'the guard returns the wrong value for an empty list', fix: 'return null instead' }], criteria: [{ n: 1, met: false }], model: 'opus-test' },
    { ok: true, verdict: 'fix', findings: [{ severity: 'blocking', file: 'src/c.ts', line: 80, problem: 'unrelated words entirely here', fix: 'add `if (items.length === 0) return 0;` back' }], criteria: [{ n: 1, met: false }], model: 'opus-test' },
  ]);
  const r = rig({ selfReview: sr });
  r.git.port.pendingDiff = async () => (sr.calls.length === 0 ? WITH : WITHOUT);
  assert.match(leftOpen(r, await r.session.run({ ticketKey: 'ABC-123' })), /undoes the previous round's fix/);
  assert.equal(sr.calls.length, 2);
});

test(`M3 stop (b) the backstop: ${SELF_REVIEW_MAX_ROUNDS} by default, \`jobs.review.rounds\` overrides it; 2.5.5: what is still open goes on to Validation`, async () => {
  assert.equal(SELF_REVIEW_MAX_ROUNDS, 3);
  const sr = reviewer(distinct(7));
  const r = rig({ selfReview: sr });
  assert.match(leftOpen(r, await r.session.run({ ticketKey: 'ABC-123' })), /still open after the backstop of 3 review round/);
  assert.equal(sr.calls.length, 3);
  assert.deepEqual(r.log.filter((l) => l.startsWith('writer:')).slice(0, 4), ['writer:first', 'writer:tests', 'writer:fix', 'writer:fix'], 'the tests are written once, before the first review');
  const sr2 = reviewer(distinct(7));
  const r2 = rig({ selfReview: sr2 });
  const deps = (r2.session as unknown as { deps: PipelineSessionDeps }).deps;
  await new PipelineSession({ ...deps, selfReviewRounds: () => 2 }).run({ ticketKey: 'ABC-123' });
  assert.equal(sr2.calls.length, 2);
});

test('A later round blocks only on what changed since the round before: a new blocking finding about untouched code is listed as minor', async () => {
  const A = ['diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '+export const a = 1;'].join('\n');
  const B1 = ['diff --git a/src/b.ts b/src/b.ts', '--- a/src/b.ts', '+++ b/src/b.ts', '@@ -1 +1 @@', '+export const b = [];'].join('\n');
  const B2 = ['diff --git a/src/b.ts b/src/b.ts', '--- a/src/b.ts', '+++ b/src/b.ts', '@@ -1 +1 @@', '+export const b = [0];'].join('\n');
  const sr = reviewer([
    BLOCKING,
    { ok: true, verdict: 'fix', findings: [{ severity: 'blocking', file: 'src/a.ts', line: 1, problem: 'a could be a getter for future callers', fix: 'make it a getter' }], criteria: [{ n: 1, met: true }], model: 'opus-test' },
  ]);
  const r = rig({ selfReview: sr });
  r.git.port.pendingDiff = async () => `${A}\n${sr.calls.length === 0 ? B1 : B2}`;
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.equal(sr.calls.length, 2, 'no third round for a late finding');
  const v = r.ui.asked('validate')[0]!.detail;
  assert.match(v, /Self-Review \(round 2 by opus-test\): passed/);
  assert.match(v, /\[minor\] src\/a\.ts:1: a could be a getter for future callers \(raised late: this code did not change since the earlier review\)/);
});

test('M3 stop (c) credit cap: the per-run credit cap refusing the review stops the run in Needs you', async () => {
  const sr = reviewer([{ ok: false, code: 'credit-cap', reason: 'The run credit cap was reached. Nothing was sent. Raise jobs.budget.creditsPerRun or wait for the period to roll over.' }]);
  const r = rig({ selfReview: sr });
  const reason = stoppedAtNeedsYou(await r.session.run({ ticketKey: 'ABC-123' }));
  assert.match(reason, /per-run credit cap refused the review call/);
  assert.equal(r.ui.asked('validate').length, 0);
});

test('M3: minor findings never stop the loop: they are listed on the Validation question', async () => {
  const sr = reviewer([...distinct(1), PASS_MINOR]);
  const r = rig({ selfReview: sr });
  r.git.port.pendingDiff = async () => 'diff --git a/src/a.ts b/src/a.ts\n+export const n = 1;';
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.equal(sr.calls.length, 2);
  assert.match(r.ui.asked('validate')[0]!.detail, /Minor findings \(not fixed\):\n- \[minor\] src\/a\.ts:3: the name is vague/);
});

test('The writer answers Self-Review\'s findings without an edit: Self-Review reviews again with that answer, once, before Validation (2.5.0: the answer must cite a real file and lines)', async () => {
  const sr = reviewer([BLOCKING, PASS_MINOR]);
  const r = rig({ selfReview: sr });
  ANSWER.text = 'The list is already guarded at src/b.ts:4.';
  const w = withFiles(r);
  try {
    const out = await w.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    assert.deepEqual(r.log.filter((l) => l.startsWith('writer:')), ['writer:first', 'writer:tests', 'writer:answered']);
    assert.equal(sr.calls.length, 2);
    assert.equal(sr.calls[0]!.answered, undefined);
    assert.match(sr.calls[1]!.answered ?? '', /^The list is already guarded at src\/b\.ts:4\./);
    assert.match(r.ui.asked('validate')[0]!.detail, /Self-Review \(round 2 by opus-test\): passed/);
  } finally {
    w.done();
  }
});

test('The checker could not read the whole source and says not met: not sent back; the person may push it, autonomy may not', async () => {
  const run = async (auto: boolean) => {
    const r = rig();
    const deps = (r.session as unknown as { deps: PipelineSessionDeps }).deps;
    const sidecar = { request: async <T,>(method: string, params: unknown): Promise<T> => (method === 'devagent/validate' ? ({ status: 'validated', verdicts: [{ acc: 'ACC-1', met: false, reason: 'the implementation files were not provided' }] } as T) : deps.sidecar.request<T>(method, params)) };
    const checks = { ...deps.checks!, checkout: undefined, readFile: async () => 'x'.repeat(500), maxContextChars: () => 100 };
    const ui = auto ? Object.assign(Object.create(r.ui), { confirmGate: async () => ({ action: 'approve' as const, auto: 'autonomous' as const }) }) : r.ui;
    const out = await new PipelineSession({ ...deps, sidecar, checks, ui }).run({ ticketKey: 'ABC-123' });
    return { r, out };
  };
  const person = await run(false);
  assert.equal(person.out.kind, 'delivered', JSON.stringify(person.out));
  assert.equal(person.r.writerCalls.filter((c) => /checker that read the files/.test(c.task ?? '')).length, 0, 'never sent back for files the checker did not read');
  assert.match(person.r.ui.asked('git-commit')[0]!.detail, /Not verified: the checker could not read every changed source file \(src\/a\.ts \(cut\)/);
  // The person validated the criterion on the Validation checklist (after Checks), so it is met by them; what the checker could not read stays said
  assert.match(pipelineResultText(person.out), /1 of 1 acceptance criteria met, not verified \(the checker could not read/);
  // The question carries a guard, so autonomy never takes it
  assert.ok(person.r.ui.guards.includes('not verified: pushing it is your call'), String(person.r.ui.guards));
  const autonomous = await run(true);
  assert.equal(autonomous.out.kind, 'committed', JSON.stringify(autonomous.out));
  assert.ok(autonomous.r.traces.includes('[jobs-devagent] commit & push: not verified and answered automatically, so nothing is pushed'));
});

test('a Validation revise starts a new Self-Review cycle (its rounds count again)', async () => {
  const [one, two] = distinct(2);
  const sr = reviewer([one!, PASS_MINOR, two!, PASS_MINOR]);
  const ui = new FakeUi(true);
  const r = rig({ ui, selfReview: sr });
  let validations = 0;
  const gateUi = Object.assign(Object.create(ui), {
    confirm: ui.confirm.bind(ui),
    confirmGate: async (_t: string, _d: string, _l: string, meta: { action: string }) =>
      meta.action === 'validate' && ++validations === 1 ? { action: 'revise' as const, instructions: 'rename the helper' } : { action: 'approve' as const },
  });
  const session = new PipelineSession({ ...(r.session as unknown as { deps: PipelineSessionDeps }).deps, ui: gateUi });
  const out = await session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.equal(sr.calls.length, 4, 'each cycle: a review, one fix round, a review (the second cycle starts its own history, so its finding is not a repeat)');
  assert.equal(validations, 2);
});

test('Self-Review that cannot run (the model fails, or answers badly, or none is wired) says so in Activity, Progress and on Validation, and the run goes on', async () => {
  for (const [port, reason] of [
    [reviewer([{ ok: false, reason: 'the model answered, but not with the review\'s JSON' }]), "the model answered, but not with the review's JSON"],
    [reviewer([new Error('No plan model is available in Copilot')]), 'No plan model is available in Copilot'],
    [undefined, 'no reviewer model is wired in this host'],
  ] as const) {
    const r = rig(port ? { selfReview: port } : {});
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    const note = `Self-Review could not run (${reason}).`;
    assert.ok(r.traces.some((l) => l.includes(note) && l.startsWith('[jobs-devagent] self-review:')), `Activity: ${note}`);
    const phase = r.recorded.progress.at(-1)!.find((p) => p.step === 'self-review')!.phases[0]!;
    // A review that failed is open (the person confirms it before Validation); a host with no reviewer at all is how it is set up
    // Review A-05 (ON PURPOSE): no reviewer at all is recorded as "not run (no reviewer)", and the push question and the pull request carry it
    assert.deepEqual([phase.status, phase.detail], [port ? 'failed' : 'done', port ? note : NO_REVIEWER_NOTE]);
    if (!port) assert.match((out as { unverified?: string }).unverified ?? '', /Self-Review not run \(no reviewer in this host\)/);
    else assert.doesNotMatch((out as { unverified?: string }).unverified ?? '', /not run \(no reviewer/);
    assert.equal(r.ui.asked('steps-open').length, port ? 1 : 0, 'a failed review is asked before Validation, never passed by');
    assert.ok(r.ui.asked('validate')[0]!.detail.includes(note), 'shown on the Validation question');
    assert.deepEqual(r.log.filter((l) => l.startsWith('writer:')), ['writer:first', 'writer:tests'], 'never blocks, never sends back');
  }
});

test('rewind to Self-Review: the change in the worktree is kept, Development is not run again, the review runs, then Checks and Validation', async () => {
  const sr = reviewer([PASS_MINOR]);
  const r = rig({ selfReview: sr });
  r.git.dirty(['src/a.ts']);
  const out = await r.session.run({ ticketKey: 'ABC-123', from: 'self-review' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.deepEqual(stepLines(r.traces).slice(0, 5), ['research', 'planning', 'self-review', 'checks', 'commit-push']);
  assert.equal(r.log.filter((l) => l === 'writer:first').length, 0, 'the code is kept');
  assert.equal(sr.calls.length, 1);
  assert.deepEqual(sr.calls[0]!.files, ['src/a.ts']);
});

test('Rewind to Validation runs Checks first (Validation shows their proof), and the run still pushes', async () => {
  const r = rig({ selfReview: reviewer([PASS_MINOR]) });
  r.git.dirty(['src/a.ts']);
  const out = await r.session.run({ ticketKey: 'ABC-123', from: 'validation' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.deepEqual(stepLines(r.traces).slice(0, 4), ['research', 'planning', 'checks', 'commit-push']);
  assert.ok(r.ui.confirms.some((q) => q.action === 'validate'), 'the checklist is asked at the end of Checks');
});

test('A step started again in the same run supersedes its failed and sent-back phases (redone); the first start changes nothing', async () => {
  const { bindRun, emitPhase, progressOf, startStep } = await import('./progress.js');
  const seen: unknown[] = [];
  const unbind = bindRun('run-redo', { steps: () => undefined, worktrees: () => undefined, gateFiles: () => undefined, progress: (p) => seen.push(p) }, () => undefined);
  startStep('run-redo', 'development');
  emitPhase('run-redo', 'development', { id: 'item:1', label: 'Item one', status: 'failed' });
  emitPhase('run-redo', 'development', { id: 'item:2', label: 'Item two', status: 'done' });
  assert.deepEqual(progressOf('run-redo')[0]!.phases.map((p) => p.status), ['failed', 'done']);
  startStep('run-redo', 'development');
  assert.deepEqual(progressOf('run-redo')[0]!.phases.map((p) => p.status), ['redone', 'done']);
  // A writer's failed part is dropped (the next round writes its own); a failed phase re-run under its id turns green in place
  emitPhase('run-redo', 'development', { id: 'w3', label: 'Part three', status: 'failed', writer: 'dev' });
  emitPhase('run-redo', 'development', { id: 'w4', label: 'Part four', status: 'done', writer: 'dev' });
  emitPhase('run-redo', 'development', { id: 'suite', label: 'Run every suite', status: 'failed' });
  startStep('run-redo', 'development');
  assert.deepEqual(progressOf('run-redo')[0]!.phases.map((p) => `${p.id}:${p.status}`), ['item:1:redone', 'item:2:done', 'w4:done', 'suite:redone']);
  emitPhase('run-redo', 'development', { id: 'suite', label: 'Run every suite', status: 'done' });
  assert.deepEqual(progressOf('run-redo')[0]!.phases.map((p) => `${p.id}:${p.status}`), ['item:1:redone', 'item:2:done', 'w4:done', 'suite:done'], 'the same row, now passed: no new item');
  unbind();
});

// ---- 2.5.0 F1a (REVIEW S3): a rebuttal drops a finding only with evidence the code has checked ----

/** A checkout with real files, so Self-Review is given src/a.ts and src/b.ts whole (b.ts has 12 lines). */
function withFiles(r: Rig, files: Record<string, string> = {}): { session: PipelineSession; dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-sr-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'src/b.ts'), `${Array.from({ length: 12 }, (_, i) => `// line ${i + 1}`).join('\n')}\n`);
  for (const [rel, text] of Object.entries(files)) writeFileSync(join(dir, rel), text);
  const deps = (r.session as unknown as { deps: PipelineSessionDeps }).deps;
  const engine = { run: async (input: DevAgentInput): Promise<DevAgentResult> => (input.task && /\[blocking\]/.test(input.task) ? (r.log.push('writer:answered'), { kind: 'nothing', message: ANSWER.text }) : deps.engine.run(input)) };
  return { session: new PipelineSession({ ...deps, root: dir, engine }), dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
/** The writer's answer to the findings; each test sets it. */
const ANSWER = { text: '' };

test('S3: a rebuttal that cites a real file and lines Review was given is read again, and the reviewer is given the cited lines as checked evidence', async () => {
  const sr = reviewer([BLOCKING, PASS_MINOR]);
  const r = rig({ selfReview: sr });
  ANSWER.text = 'The empty list is already guarded, see src/b.ts:4-5.';
  const w = withFiles(r);
  try {
    const out = await w.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    assert.equal(sr.calls.length, 2);
    assert.match(sr.calls[1]!.answered ?? '', /already guarded, see src\/b\.ts:4-5/);
    assert.match(sr.calls[1]!.answered ?? '', /src\/b\.ts lines 4-5:\n4: \/\/ line 4\n5: \/\/ line 5/, 'the lines are read by code from the file');
  } finally {
    w.done();
  }
});

test('Self-Review\'s open findings are asked before the run moves on; a "Stop" ends it there with the edits kept, and nothing later runs', async () => {
  const sr = reviewer([BLOCKING, PASS_MINOR]);
  const r = rig({ selfReview: sr, ui: Object.assign(new FakeUi(true), { by: { 'review-open': false } }) });
  ANSWER.text = 'The list is already guarded at line 4.';
  const w = withFiles(r);
  try {
    const out = await w.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'uncommitted', JSON.stringify(out));
    assert.match((out as { reason: string }).reason, /Self-Review/);
    assert.equal(r.ui.asked('review-open').length, 1);
    assert.equal(r.ui.asked('validate').length, 0, 'Validation is never reached with Self-Review open');
  } finally {
    w.done();
  }
});

// B5a (ON PURPOSE, the three S3 tests below): a finding that stands after the writer's answer no longer "stays listed on Validation": it is no progress or a dispute, and the run stops in Needs you with the finding named.
test('S3: a rebuttal that cites no file and lines (or a file or lines Review was not given) is not a rebuttal: no review on its word, the findings stand; 2.5.5: open for the person at Validation, not a stop', async () => {
  for (const text of ['The list is already guarded at line 4.', 'Guarded, see src/zzz.ts:1-2.', 'Guarded, see src/b.ts:40-50.']) {
    const sr = reviewer([BLOCKING, PASS_MINOR]);
    const r = rig({ selfReview: sr });
    ANSWER.text = text;
    const w = withFiles(r);
    try {
      const out = await w.session.run({ ticketKey: 'ABC-123' });
      assert.notEqual(out.kind, 'uncommitted', JSON.stringify(out));
      assert.equal(sr.calls.length, 1, `no second review on: ${text}`);
      assert.ok(sr.calls.every((c) => c.answered === undefined));
      // The finding is the person's at Self-Review's own question, before the run moves on; accepted, Validation notes it
      const q = r.ui.asked('review-open')[0]?.detail ?? '';
      assert.match(q, /## Open findings\n\n- \[blocking\] src\/b\.ts:9: the empty list throws/, 'the finding is listed for the person');
      assert.match(q, /cited no file and lines that were in what Review was given/);
      assert.match(r.ui.asked('validate')[0]?.detail ?? '', /accepted by you as they are/);
      const review = r.recorded.progress.at(-1)!.find((p) => p.step === 'self-review')!.phases;
      assert.equal(review.at(-1)!.status, 'done', 'Self-Review is green before the run moves on: the person accepted it');
      assert.equal(r.ui.asked('steps-open').length, 0, 'nothing left open behind Validation');
    } finally {
      w.done();
    }
  }
});

test('S3: the reviewer cannot drop a finding on a rebuttal whose evidence covers another file: it is put back and listed', async () => {
  // Round 1 blocks on src/b.ts; the writer cites src/a.ts (real) only; the reviewer then "agrees" and reports nothing: the b.ts finding stays.
  const sr = reviewer([BLOCKING, { ok: true, verdict: 'pass', findings: [], criteria: [{ n: 1, met: true }], model: 'opus-test' }]);
  const r = rig({ selfReview: sr });
  ANSWER.text = 'Nothing to change, src/a.ts:1 shows it.';
  const w = withFiles(r);
  try {
    const out = await w.session.run({ ticketKey: 'ABC-123' });
    assert.notEqual(out.kind, 'uncommitted', JSON.stringify(out));
    assert.equal(sr.calls.length, 2);
    assert.match(r.ui.asked('validate')[0]?.detail ?? '', /\[blocking\] src\/b\.ts:9: the empty list throws/, 'not dropped: no verified citation covers src/b.ts; it is listed for the person');
  } finally {
    w.done();
  }
});

test('S3: the reviewer drops a finding when a verified citation covers its file and the reviewer agrees', async () => {
  const sr = reviewer([BLOCKING, { ok: true, verdict: 'pass', findings: [], criteria: [{ n: 1, met: true }], model: 'opus-test' }]);
  const r = rig({ selfReview: sr });
  ANSWER.text = 'It is guarded: src/b.ts:4.';
  const w = withFiles(r);
  try {
    const out = await w.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    assert.doesNotMatch(r.ui.asked('validate')[0]!.detail, /the empty list throws/);
  } finally {
    w.done();
  }
});

test('S3: files cut by the budget are named to the reviewer as "not shown", never omitted silently', async () => {
  const sr = reviewer([PASS_MINOR]);
  const r = rig({ selfReview: sr });
  const w = withFiles(r, { 'src/a.ts': `export const big = '${'x'.repeat(90_000)}';\n` });
  try {
    await w.session.run({ ticketKey: 'ABC-123' });
    assert.deepEqual(sr.calls[0]!.notShown, ['src/a.ts']);
    assert.ok(!sr.calls[0]!.sources?.some((s) => s.path === 'src/a.ts'));
  } finally {
    w.done();
  }
});

test('S3: one rebuttal round per change: a second answer without an edit is not reviewed again', async () => {
  // Round 1 blocks, the writer rebuts (review 2, still blocking): a dispute, and the chain is empty in B5a, so Needs you; the writer is not asked twice.
  // B6 (ON PURPOSE): the person is now ASKED on the dispute card; here they do not answer (the question is declined), so the stop, and every assertion, stays as it was.
  const sr = reviewer([BLOCKING]);
  const r = rig({ selfReview: sr });
  r.ui.by.dispute = false;
  ANSWER.text = 'Guarded, see src/b.ts:4.';
  const w = withFiles(r);
  try {
    const out = await w.session.run({ ticketKey: 'ABC-123' });
    assert.match(stoppedAtNeedsYou(out), /the writer disputes a finding and the reviewer holds it/);
    assert.equal(sr.calls.length, 2);
    assert.equal(sr.calls.filter((c) => c.answered !== undefined).length, 1);
    assert.equal(r.log.filter((l) => l === 'writer:answered').length, 1);
  } finally {
    w.done();
  }
});

test('M4: a disputed finding goes down the chain: a resolver that decides for the writer drops it, one for the reviewer sends it back, the empty chain goes to the person', async () => {
  const chainOf = (decision: 'writer' | 'reviewer'): PipelineSessionDeps['disputes'] => async () => ({ decision, by: 'planner', reason: 'ruled', tried: ['rlcd', 'planner'] });
  // writer is right: the finding is dropped, the run goes on
  {
    const sr = reviewer([BLOCKING, BLOCKING]);
    const r = rig({ selfReview: sr });
    ANSWER.text = 'It is guarded: src/b.ts:4.';
    const w = withFiles(r);
    try {
      const deps = (w.session as unknown as { deps: PipelineSessionDeps }).deps;
      const out = await new PipelineSession({ ...deps, disputes: chainOf('writer') }).run({ ticketKey: 'ABC-123' });
      assert.equal(out.kind, 'delivered', JSON.stringify(out));
      assert.match(r.ui.asked('validate')[0]!.detail, /Dispute: planner ruled for the writer on src\/b\.ts:9 \(ruled\); the finding is dropped/);
      assert.doesNotMatch(r.ui.asked('validate')[0]!.detail, /\[blocking\] src\/b\.ts:9/);
    } finally {
      w.done();
    }
  }
  // reviewer is right: it goes back to Development even though it is a repeat
  {
    const sr = reviewer([BLOCKING, BLOCKING, PASS_MINOR]);
    const r = rig({ selfReview: sr });
    ANSWER.text = 'It is guarded: src/b.ts:4.';
    const w = withFiles(r);
    try {
      const deps = (w.session as unknown as { deps: PipelineSessionDeps }).deps;
      // the writer answers the first time (the rebuttal), and really fixes when the dispute is ruled against it
      let asked = 0;
      const engine = { run: async (input: DevAgentInput): Promise<DevAgentResult> => (input.task && /\[blocking\]/.test(input.task) && asked++ > 0 ? (r.log.push('writer:fix'), { kind: 'applied', files: [{ path: 'src/b.ts', added: 1, removed: 0 }], summary: 'fixed', uncommitted: ['src/b.ts'] } as DevAgentResult) : deps.engine.run(input)) };
      const out = await new PipelineSession({ ...deps, engine, disputes: chainOf('reviewer') }).run({ ticketKey: 'ABC-123' });
      assert.equal(out.kind, 'delivered', JSON.stringify(out));
      assert.equal(sr.calls.length, 3);
      assert.ok(r.log.includes('writer:fix'), 'sent back to Development');
    } finally {
      w.done();
    }
  }
});

// B6 M4: a dispute that reaches the person asks on the needs-you card (a `dispute` gate). The pick is the person's answer: it teaches RLCD, Disregard is an
// Activity line, Fix now goes back to the writer, Follow-up story writes nothing without the yes.
type PersonRig = { tasks: string[]; r: Rig; w: ReturnType<typeof withFiles>; labels: { choice: string; why?: string }[]; stories: string[]; run: () => Promise<PipelineLocalResult> };
function personRig(answer: GateAnswer | 'none', opts: { consent?: boolean; scripts?: SelfReviewResult[]; writerFixes?: boolean } = {}): PersonRig {
  const sr = reviewer(opts.scripts ?? [BLOCKING, BLOCKING, PASS_MINOR]);
  const r = rig({ selfReview: sr });
  r.ui.by.dispute = opts.consent === true;
  ANSWER.text = 'It is guarded: src/b.ts:4.';
  const w = withFiles(r);
  const labels: PersonRig['labels'] = [];
  const stories: string[] = [];
  const base = (w.session as unknown as { deps: PipelineSessionDeps }).deps;
  const ui = Object.assign(Object.create(base.ui), {
    confirmGate: async (t: string, d: string, l: string, meta: { action: string }) => {
      r.ui.confirms.push({ title: t, detail: d, label: l, action: meta.action });
      return meta.action === 'dispute' ? (answer === 'none' ? { action: 'decline' as const } : answer) : { action: 'approve' as const };
    },
  });
  let asked = 0;
  const tasks: string[] = [];
  const engine = { run: async (input: DevAgentInput): Promise<DevAgentResult> => (input.task && tasks.push(input.task), input.task && /\[blocking\]/.test(input.task) && (asked++ > 0 || opts.writerFixes) ? (r.log.push('writer:fix'), { kind: 'applied', files: [{ path: 'src/b.ts', added: 1, removed: 0 }], summary: 'fixed', uncommitted: ['src/b.ts'] } as DevAgentResult) : base.engine.run(input)) };
  const session = new PipelineSession({
    ...base,
    ui,
    engine,
    disputePerson: { label: async (l) => void labels.push({ choice: l.choice, ...(l.why ? { why: l.why } : {}) }), createStory: async (d) => (stories.push(d.summary), { ok: true, key: 'ABC-200', summary: 'created ABC-200' }) },
  });
  return { tasks, r, w, labels, stories, run: () => session.run({ ticketKey: 'ABC-123' }) };
}
const person = (verdict: 'fix_now' | 'follow_up' | 'disregard' | 'other', text?: string): GateAnswer => ({ action: 'pick', verdict, ...(text ? { text } : {}), byPerson: true });

test('B6 M4: the question is asked once on the dispute card, and a person who does not answer leaves the run in Needs you (no label)', { timeout: 60_000 }, async () => {
  const p = personRig('none');
  try {
    const out = await p.run();
    assert.match(stoppedAtNeedsYou(out), /the writer disputes a finding and the reviewer holds it/);
    assert.deepEqual(p.labels, [], 'no answer, no label');
    assert.deepEqual(p.stories, []);
  } finally {
    p.w.done();
  }
});

test('B6 M4: Disregard: the finding is dropped, an Activity line says why, and the pick is the RLCD label (option 3)', { timeout: 60_000 }, async () => {
  const p = personRig(person('disregard'), { scripts: [BLOCKING, BLOCKING] });
  try {
    const out = await p.run();
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    assert.deepEqual(p.labels, [{ choice: 'option:3' }]);
    assert.ok(p.r.traces.some((t) => /dispute: Disregarded src\/b\.ts:9/.test(t) && /Reason/.test(t)), p.r.traces.join('\n'));
    assert.match(p.r.ui.asked('validate')[0]!.detail, /you chose Disregard on src\/b\.ts:9; the finding is dropped/);
  } finally {
    p.w.done();
  }
});

test('B6 M4: Fix now goes back to the writer once more, and the pick is option 1', { timeout: 60_000 }, async () => {
  const p = personRig(person('fix_now'));
  try {
    const out = await p.run();
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    assert.deepEqual(p.labels, [{ choice: 'option:1' }]);
    assert.ok(p.r.log.includes('writer:fix'), 'sent back to Development');
  } finally {
    p.w.done();
  }
});

test('B6 M4: Other sends the person\'s words to the writer and labels every option wrong', { timeout: 60_000 }, async () => {
  const p = personRig(person('other', 'Guard it in the caller instead'));
  try {
    await p.run();
    assert.deepEqual(p.labels, [{ choice: 'other', why: 'Guard it in the caller instead' }]);
    assert.ok(p.tasks.some((t) => /You said: Guard it in the caller instead/.test(t)), `the writer was given the words: ${p.tasks.join(' | ')}`);
  } finally {
    p.w.done();
  }
});

test('B6 M4: Follow-up story: no story is written without the yes; with it, one is, through the writer', { timeout: 60_000 }, async () => {
  const no = personRig(person('follow_up'), { scripts: [BLOCKING, BLOCKING], consent: false });
  try {
    const out = await no.run();
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    assert.deepEqual(no.stories, [], 'no yes, no write');
    assert.deepEqual(no.labels, [{ choice: 'option:2' }]);
    assert.ok(no.r.traces.some((t) => /Follow-up story not created/.test(t)));
    assert.equal(no.r.ui.asked('dispute').length >= 1, true, 'consent was asked');
  } finally {
    no.w.done();
  }
  const yes = personRig(person('follow_up'), { scripts: [BLOCKING, BLOCKING], consent: true });
  try {
    await yes.run();
    assert.equal(yes.stories.length, 1);
    assert.match(yes.stories[0]!, /^Follow-up: /);
    assert.ok(yes.r.traces.some((t) => /Follow-up story ABC-200 created/.test(t)));
  } finally {
    yes.w.done();
  }
});

// ---------------------------------------------------------------------------------------------------------------- the structured plan in the run

const STRUCTURED = {
  plan: '## Files\n- a\n## Approach\n- b\n## Criteria mapping\n- 1: a\n## Risks\n- d\n## Test plan\n- e\n',
  items: [{ id: 'a', files: [{ path: 'src/a.ts' }], criterion: 1 }],
  criteriaMapping: [{ criterion: 1, items: ['a'] }],
  capabilities: ['edit.worktree'],
  risks: ['d'],
};

test('B8a M3: an approved structured plan is stored (structured plus text) and the card still shows the text; the planner is handed the checks it needs', async () => {
  const store = new MemoryPlanStore();
  const envs: (Parameters<PlanPort['generate']>[1])[] = [];
  const r = rig({ planStore: store, planner: { generate: async (_i, env): Promise<PlanResult> => (envs.push(env), { ok: true, text: STRUCTURED.plan.trim(), structured: STRUCTURED, model: 'opus-test' }) } });
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered');
  const saved = await store.read('ABC-123');
  assert.deepEqual(saved?.structured, STRUCTURED);
  assert.equal(saved?.text, STRUCTURED.plan.trim());
  assert.match(r.ui.asked('plan-approve')[0]!.detail, /## Files\n- a/);
  assert.ok(envs[0] && envs[0].criteriaCount >= 1, 'the criteria count reaches the checks');
  assert.equal(await envs[0]!.fileExists(undefined, 'no/such/file.ts'), false, 'the repo search is wired to the run checkout');
});

test('B8a M3: notes given with the approval are part of the stored plan; a declined plan stores nothing', async () => {
  const store = new MemoryPlanStore();
  const gateUi = Object.assign(new FakeUi(true), { confirmGate: async (_t: string, _d: string, _l: string, meta: { action: string }) => (meta.action === 'plan-approve' ? { action: 'approve' as const, notes: 'use the existing helper' } : { action: 'approve' as const }) });
  const r = rig({ planStore: store, ui: gateUi });
  assert.equal((await r.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
  assert.match((await store.read('ABC-123'))?.text ?? '', /use the existing helper/);
  const s2 = new MemoryPlanStore();
  const declined = rig({ planStore: s2, ui: Object.assign(new FakeUi(true), { by: { 'plan-approve': false } }) });
  assert.equal((await declined.session.run({ ticketKey: 'ABC-123' })).kind, 'uncommitted');
  assert.equal(await s2.read('ABC-123'), undefined);
});

test('a plan the checks refused twice is a question: "Plan it again" and the person\'s words both reach the Planner, and the run goes on with the new plan', async () => {
  for (const answer of [{ action: 'approve' as const }, { action: 'revise' as const, instructions: 'src/ghost.ts is new, create it' }]) {
    const store = new MemoryPlanStore();
    const given: (string | undefined)[] = [];
    const planner = {
      generate: async (i: { instructions?: string }): Promise<PlanResult> => {
        given.push(i.instructions);
        return given.length === 1 ? { ok: false, reason: 'refused', refused: ['these files are not in the repository: src/ghost.ts'] } : { ok: true, text: STRUCTURED.plan.trim(), structured: STRUCTURED };
      },
    };
    const r = rig({ planStore: store, planner });
    const metas: unknown[] = [];
    const ui = r.ui as unknown as { confirmGate?: (title: string, detail: string, label: string, meta: unknown) => Promise<unknown> };
    ui.confirmGate = async (title, detail, label, meta) => {
      if (!/refused twice/.test(title)) return { action: 'approve' };
      metas.push(meta);
      assert.match(detail, /src\/ghost\.ts/);
      assert.equal(label, 'Plan it again');
      return answer;
    };
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    assert.equal(given.length, 2);
    assert.match(given[1]!, /src\/ghost\.ts/);
    if (answer.action === 'revise') assert.match(given[1]!, /is new, create it/);
    assert.ok((metas[0] as { guard?: string }).guard, 'no mode answers it');
  }
});

test('B8a M2: a plan the checks refused twice, with the question stopped, ends at Needs you with the refusals: no write, no stored plan, no assembled fallback', async () => {
  const store = new MemoryPlanStore();
  const r = rig({ planStore: store, ui: Object.assign(new FakeUi(true), { by: { 'plan-approve': false } }), planner: { generate: async (): Promise<PlanResult> => ({ ok: false, reason: 'the plan checks refused the plan twice', refused: ['13.2: these files are not in the repository and are not marked new: src/ghost.ts'] }) } });
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'uncommitted');
  assert.match(out.kind === 'uncommitted' ? out.reason : '', /Needs you/);
  assert.match(out.kind === 'uncommitted' ? out.reason : '', /src\/ghost\.ts/);
  assert.equal(r.ui.asked('plan-approve').length, 1);
  assert.equal(r.writerCalls.length, 0);
  assert.equal(await store.read('ABC-123'), undefined);
});

test('B8a M4: a ruling by the Planner drops the finding but is NOT an RLCD label: only the person\'s own tie-break teaches RLCD', async () => {
  const labels: unknown[] = [];
  const sr = reviewer([BLOCKING, BLOCKING]);
  const r = rig({ selfReview: sr });
  ANSWER.text = 'It is guarded: src/b.ts:4.';
  const w = withFiles(r);
  try {
    const deps = (w.session as unknown as { deps: PipelineSessionDeps }).deps;
    const planner = createPlannerResolver({ ask: async () => ({ text: JSON.stringify({ decision: 'writer', reason: 'the plan only asks for the guard at src/b.ts:4' }) }), scan: async () => false });
    const out = await new PipelineSession({ ...deps, disputes: createDisputeChain({ planner }), disputePerson: { label: async (l) => void labels.push(l) } }).run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'delivered', JSON.stringify(out));
    assert.match(r.ui.asked('validate')[0]!.detail, /Dispute: planner ruled for the writer on src\/b\.ts:9 \(the plan only asks for the guard at src\/b\.ts:4\); the finding is dropped/);
    assert.deepEqual(labels, [], 'no RLCD label was written for the Planner\'s ruling');
  } finally {
    w.done();
  }
});

test('B8a: a need no available tool can do, stated by the Planner, stops at Needs you with the list: never dropped, never planned around', async () => {
  const store = new MemoryPlanStore();
  const r = rig({ planStore: store, ui: Object.assign(new FakeUi(true), { by: { 'plan-approve': false } }), planner: { generate: async (): Promise<PlanResult> => ({ ok: false, reason: 'cannot', notAchievable: [{ need: 'a Kubernetes cluster', missingCapability: 'k8s.write' }] }) } });
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'uncommitted');
  assert.match(out.kind === 'uncommitted' ? out.reason : '', /Needs you.*a Kubernetes cluster \(missing capability: k8s\.write\)/);
  assert.equal(r.ui.asked('plan-approve').length, 1);
  assert.equal(r.writerCalls.length, 0);
  assert.equal(await store.read('ABC-123'), undefined);
});

// ---------------------------------------------------------------------------------------------------------------- roster and probed models in the plan checks, person picks win

const SUBS = {
  ...STRUCTURED,
  subPlans: [{ id: 'x', dependsOn: [], agent: 'development', model: 'claude-opus-5.5', items: STRUCTURED.items, capabilities: ['edit.worktree'], criteria: [1] }],
};

test('B8b M1: the roster agents and the probed model list reach the plan checks; the person pick replaces the Planner choice, is stored and said in Activity', async () => {
  const store = new MemoryPlanStore();
  const envs: (Parameters<PlanPort['generate']>[1])[] = [];
  const r = rig({
    planStore: store,
    planner: { generate: async (_i, env): Promise<PlanResult> => (envs.push(env), { ok: true, text: STRUCTURED.plan.trim(), structured: SUBS as never }) },
    extra: { roster: { agents: async () => ['J.O.B.S Researcher'], models: async () => ['claude-opus-5.5', 'claude-sonnet-5.5'] }, picks: { model: () => 'claude-sonnet-5.5' } },
  });
  assert.equal((await r.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
  assert.deepEqual(envs[0]!.agents, ['J.O.B.S Researcher']);
  assert.deepEqual(envs[0]!.models, ['claude-opus-5.5', 'claude-sonnet-5.5']);
  assert.equal((await store.read('ABC-123'))?.structured?.subPlans?.[0]?.model, 'claude-sonnet-5.5', 'the stored plan carries the person pick');
  assert.ok(r.traces.some((t) => /sub-plan x: your model pick claude-sonnet-5\.5 replaces the Planner's claude-opus-5\.5/.test(t)), 'Activity says it');
});

test('B8b M1: no roster wired: the checks get no agents or models (fail closed, as before)', async () => {
  const envs: (Parameters<PlanPort['generate']>[1])[] = [];
  const r = rig({ planner: { generate: async (_i, env): Promise<PlanResult> => (envs.push(env), { ok: true, text: STRUCTURED.plan.trim(), structured: STRUCTURED }) } });
  await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(envs[0]!.agents, undefined);
  assert.equal(envs[0]!.models, undefined);
});

// ---------------------------------------------------------------------------------------------------------------- the direct lane in the run

const laneThresholds = (files: number, lines = 400) => ({ files, lines, filesLabel: 'test value', linesLabel: 'test value' });

test('B8b M4: a Direct run under the thresholds stays Direct: said once, no re-plan, no tray line', async () => {
  const tray: string[] = [];
  const recorded: unknown[] = [];
  const r = rig({ extra: { lane: { enabled: () => true, thresholds: () => laneThresholds(8), record: (x) => void recorded.push(x) }, tray: (l) => void tray.push(l) } });
  assert.equal((await r.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
  assert.deepEqual(recorded, [{ files: 2, lines: 3 }], 'the size of the run is kept once, for the thresholds of later runs');
  assert.ok(r.traces.some((t) => /Lane: Direct/.test(t)));
  assert.equal(r.traces.filter((t) => /Lane: Planned, was Direct/.test(t)).length, 0);
  assert.equal(r.planCalls.length, 1);
  assert.deepEqual(tray, []);
});

test('B8b M4: files over the threshold escalate: "Lane: Planned, was Direct" in Activity, the trigger on a tray line, and a re-plan with the state so far', async () => {
  const tray: string[] = [];
  const r = rig({ extra: { lane: { enabled: () => true, thresholds: () => laneThresholds(1) }, tray: (l) => void tray.push(l) } });
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.ok(r.traces.some((t) => /Lane: Planned, was Direct \(2 files changed, over 1/.test(t)), 'Activity says it');
  assert.equal(tray.length, 1);
  assert.match(tray[0]!, /^Lane: Planned, was Direct: 2 files changed, over 1/);
  assert.equal(r.planCalls.length, 2, 're-planned once');
  assert.match(r.planCalls[1]!.instructions ?? '', /2 files changed, over 1.*src\/a\.ts, src\/b\.ts/s, 'the Planner is given the trigger and the files so far');
});

test('Past the size threshold within the approved plan, the run is Planned but not re-planned, and says why; beyond the plan, it re-plans naming what went beyond', async () => {
  const both = { ...STRUCTURED, items: [{ id: 'a', files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }], criterion: 1 }] };
  const tray: string[] = [];
  const within = rig({ planner: { generate: async (): Promise<PlanResult> => ({ ok: true, text: STRUCTURED.plan.trim(), structured: both as never, model: 'opus-test' }) }, extra: { lane: { enabled: () => true, thresholds: () => laneThresholds(1) }, tray: (l) => void tray.push(l) } });
  assert.equal((await within.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
  assert.equal(within.planCalls.length, 0, 'the planner port was replaced: count its calls below');
  assert.ok(within.traces.some((t) => /Lane: Planned in size, was Direct \(2 files changed, over 1 \(test value\)\); not re-planned: every file the change touched is one the approved plan names/.test(t)), within.traces.join('\n'));
  assert.ok(!within.traces.some((t) => /replan:|writer runs again for the new plan/.test(t)), 'no re-plan');
  assert.match(tray[0]!, /not re-planned/, 'said on the tray too: never silent');
  const plans: string[] = [];
  const beyond = rig({ planner: { generate: async (i): Promise<PlanResult> => (plans.push(i.instructions ?? ''), { ok: true, text: STRUCTURED.plan.trim(), structured: STRUCTURED as never, model: 'opus-test' }) }, extra: { lane: { enabled: () => true, thresholds: () => laneThresholds(1) } } });
  await beyond.session.run({ ticketKey: 'ABC-123' });
  assert.ok(beyond.traces.some((t) => /Lane: the change went beyond the approved plan: src\/b\.ts/.test(t)));
  assert.equal(plans.length, 2, 're-planned once');
  assert.match(plans[1]!, /It went beyond the approved plan: src\/b\.ts are not named by it/);
});

test('B8b M4: a Direct run escalates only once, and a run with the lane switched off never says Direct', async () => {
  const tray: string[] = [];
  const once = rig({ extra: { lane: { enabled: () => true, thresholds: () => laneThresholds(1) }, tray: (l) => void tray.push(l) } });
  await once.session.run({ ticketKey: 'ABC-123' });
  assert.equal(tray.length, 1);
  const off = rig({ extra: { lane: { enabled: () => false, thresholds: () => laneThresholds(1) } } });
  await off.session.run({ ticketKey: 'ABC-123' });
  assert.ok(!off.traces.some((t) => /Lane:/.test(t)));
});

// ---------------------------------------------------------------------------------------------------------------- a plan that stops is always a visible needs-you item with its list

import { MemoryLedgerStore, WorkLedger } from '../../cockpit/ledger.js';
import { stopNeedsYou } from './session.js';

const LONG_NEEDS = Array.from({ length: 6 }, (_, i) => ({ need: `provision the production Kubernetes cluster number ${i + 1} with autoscaling and a service mesh`, missingCapability: `k8s.write.${i + 1}` }));
const LONG_REFUSED = Array.from({ length: 6 }, (_, i) => `13.2: these files are not in the repository and are not marked new: src/generated/module${i + 1}/handlers/really-long-file-name-${i + 1}.ts`);

for (const [name, planner] of [
  ['notAchievable', { generate: async (): Promise<PlanResult> => ({ ok: false, reason: 'cannot', notAchievable: LONG_NEEDS }) }],
  ['refused twice', { generate: async (): Promise<PlanResult> => ({ ok: false, reason: 'refused twice', refused: LONG_REFUSED }) }],
] as const) {
  test(`B8b M5: a plan stop (${name}) is a visible needs-you item on the existing card, and its text names the list within the card's limit`, async () => {
    const r = rig({ planner });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    const text = stopNeedsYou(out);
    assert.ok(text, 'a stop is never silent: stopNeedsYou gives the card text');
    const ledger = new WorkLedger(new MemoryLedgerStore(), () => 1_700_000_000_000);
    ledger.startRun('ABC-123', 'Add a thing');
    ledger.stopped('ABC-123', text!);
    const rec = ledger.get('run:ABC-123')!;
    assert.deepEqual([rec.status, rec.gate], ['waiting', 'stopped'], 'the existing Needs you card');
    assert.match(rec.gateText ?? '', /Needs you/);
    const shown = rec.gateText ?? '';
    if (name === 'notAchievable') for (let i = 1; i <= 2; i++) assert.match(shown, new RegExp(`k8s\\.write\\.${i}\\b`), `item ${i} of the list is on the card`);
    else for (let i = 1; i <= 2; i++) assert.match(shown, new RegExp(`module${i}\\b`), `item ${i} of the list is on the card`);
    assert.match(shown, /and 4 more|\b6\b/, 'what does not fit is counted, not silently cut');
  });
}

// ---- the Developer slot in the pipeline ----------------------------------------------------------------------------------------------

const ECS_CREATE: PlanCreate = { kind: 'ecs-service', tool: 'jobs_awsWrite', operation: 'ecs:CreateService', spec: { cluster: 'main', service: 'api-svc' }, criterion: 1, playbook: { environment: 'non-prod', prod: 'no', operations: 'ecs:CreateService', iam: 'x', rollback: 'x', verification: 'x' } };

test('B8c M1: the writer is handed the plan\'s sub-plan (items, toolset, creates) and the criteria; with no structured plan it gets no slot', async () => {
  const structured = planForTest(['aws.write'], [ECS_CREATE]);
  const withPlan = rig({ planner: { async generate(): Promise<PlanResult> { return { ok: true, text: '## Files\n- a\n## Approach\n- b\n## Criteria mapping\n- c\n## Risks\n- d\n## Test plan\n- e\n', structured }; } } });
  const out = await withPlan.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  const slot = withPlan.writerCalls[0]!.slot;
  assert.ok(slot, 'the Developer slot is given the sub-plan');
  assert.deepEqual(slot!.sub.items.map((i) => i.id), ['i1']);
  assert.ok(slot!.sub.toolset!.tools.some((t) => t.id === 'jobs_awsWrite'));
  assert.ok(slot!.criteria.some((c) => /There is a thing/.test(c)), slot!.criteria.join('|'));
  assert.equal(slot!.plan.creates!.length, 1);
  const plain = rig();
  await plain.session.run({ ticketKey: 'ABC-123' });
  assert.equal(plain.writerCalls[0]!.slot, undefined, 'a text-only plan has no items, tools or creates to hand over');
});

function actionRig(notes: (n: number) => string | undefined, reviews: SelfReviewResult[]) {
  const sr = reviewer(reviews);
  let n = 0;
  const calls: string[] = [];
  const holder: { r?: Rig } = {};
  const engine = {
    async run(input: DevAgentInput): Promise<DevAgentResult> {
      if (input.task?.startsWith('The code change is written and approved')) return { kind: 'nothing', message: 'covered' };
      n++;
      calls.push(input.task ?? 'first');
      holder.r!.git.dirty(['src/a.ts']);
      const note = notes(n);
      return { kind: 'applied', summary: 'Did it.', files: [{ path: 'src/a.ts', added: 1, removed: 0 }], uncommitted: ['src/a.ts'], ...(note ? { actions: [{ action: { tool: 'jobs_awsWrite', createRef: 3, args: {} }, status: 'refused' as const, reason: 'createRef 3 is not one of this sub-plan\'s creates', back: true }], actionNote: note } : {}) };
    },
  };
  const r = rig({ selfReview: sr, extra: { engine } });
  holder.r = r;
  return { r, sr, calls };
}
const REFUSED_NOTE = "J.O.B.S did not run these actions of yours:\n- jobs_awsWrite (createRef 3): REFUSED: createRef 3 is not one of this sub-plan's creates";

test('B8c M2: a refused action goes back to Development WITH its reason, and only after Self-Review: Development, Self-Review, Development, Self-Review, Validation', async () => {
  const { r, sr, calls } = actionRig((n) => (n === 1 ? REFUSED_NOTE : undefined), [PASS_MINOR, PASS_MINOR]);
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.deepEqual(stepLines(r.traces).slice(2, 9), ['development', 'tests', 'self-review', 'development', 'tests', 'self-review', 'checks'], 'every Development round runs the tests again before the review');
  assert.equal(sr.calls.length, 2, 'the change is reviewed again after the writer re-entry');
  assert.match(calls[1]!, /REFUSED: createRef 3 is not one of this sub-plan's creates/);
  const dev = r.recorded.progress.at(-1)!.find((p) => p.step === 'development')!.phases;
  assert.ok(dev.some((p) => p.id === 'actions' && /1 refused/.test(p.detail ?? '')), JSON.stringify(dev));
});

test('B8c M2: actions refused again and again stop the run for the person after MAX_ACTION_RETURNS (never an endless loop)', async () => {
  const { r, calls } = actionRig(() => REFUSED_NOTE, Array.from({ length: 8 }, () => PASS_MINOR));
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'uncommitted', JSON.stringify(out));
  assert.match(out.kind === 'uncommitted' ? out.reason : '', /actions were refused 3 times/);
  assert.equal(calls.length, 4, 'the first write and three returns');
});

test('B8c M4: in Checks, a writer with "no further change" puts the question to the person instead of using the next retry', async () => {
  let failing = true;
  const checks = {
    runner: { run: async () => ({ code: failing ? 1 : 0, output: failing ? 'FAIL: 1 failing' : 'ok', timedOut: false, ms: 1 }) },
    root: '/repo',
    commands: async () => ({ configured: true as const, lint: ['eslint .'], suites: [] as SuiteConfig[], source: 'the setup configuration' }),
    checkout: () => ({ cwd: '/repo', addDirs: [] }),
  };
  const noChange = (): { r: Rig; asks: string[] } => {
    const holder: { r?: Rig } = {};
    // The first write applies; every later writer call (the fix rounds) answers "no further change".
    let wrote = false;
    const engine = {
      async run(input: DevAgentInput): Promise<DevAgentResult> {
        if (wrote) {
          holder.r!.log.push('writer:fix');
          return { kind: 'nothing', message: 'no further change' };
        }
        wrote = true;
        holder.r!.log.push('writer:first');
        holder.r!.git.dirty(['src/a.ts']);
        void input;
        return { kind: 'applied', summary: 'Did it.', files: [{ path: 'src/a.ts', added: 1, removed: 0 }], uncommitted: ['src/a.ts'] };
      },
    };
    const r = rig({ extra: { checks, engine } });
    holder.r = r;
    const asks: string[] = [];
    const base = r.ui.confirm.bind(r.ui);
    r.ui.confirm = async (title, detail, label, meta) => {
      if (meta?.action === 'tests-env') asks.push(title);
      return base(title, detail, label, meta);
    };
    return { r, asks };
  };
  const declined = noChange();
  declined.r.ui.by['tests-env'] = false;
  const out = await declined.r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'checks_failed', JSON.stringify(out));
  assert.equal(declined.asks.length, 1, 'the person is asked, once');
  assert.match(declined.asks[0]!, /^The writer says there is nothing more to change/, 'D4: its own wording');
  assert.equal(declined.r.log.filter((l) => l === 'writer:fix').length, 2, 'one Tests-step round and ONE Checks round said nothing: the question replaced the next retry, so no third writer call');
  // B8d D4, ON PURPOSE (was: a yes runs the checks again): the answers are Send back with instructions / Go on, not verified / Stop. "Go on, not verified" goes on past the failing check,
  // marked not verified (the person is asked before anything is pushed); "Stop" (a decline) ends the run as before.
  failing = true;
  const again = noChange();
  const ask = again.r.ui.confirm;
  again.r.ui.confirm = async (title, detail, label, meta) => {
    return ask(title, detail, label, meta);
  };
  const out2 = await again.r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out2.kind, 'delivered', JSON.stringify(out2));
  assert.equal(again.asks.length, 1);
  assert.ok(again.r.traces.some((l) => /checks: .*going on, not verified/.test(l)), 'the go-on is traced as not verified');
});

test('D4 (7): the pipeline Commit and Push gate REFUSES a workflow change no plan covers (workflow-change-asks): nothing committed, the reason names the file and Back to Planning', async () => {
  const holder: { r?: Rig } = {};
  const engine = {
    async run(input: DevAgentInput): Promise<DevAgentResult> {
      if (input.task?.startsWith('The code change is written and approved')) return { kind: 'nothing', message: 'covered' };
      holder.r!.git.dirty(['.github/workflows/deploy.yml']);
      return { kind: 'applied', summary: 'Did it.', files: [{ path: '.github/workflows/deploy.yml', added: 3, removed: 0 }], uncommitted: ['.github/workflows/deploy.yml'] };
    },
  };
  const r = rig({ extra: { engine } });
  holder.r = r;
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'uncommitted', JSON.stringify(out));
  const reason = out.kind === 'uncommitted' ? out.reason : '';
  assert.match(reason, /\.github\/workflows\/deploy\.yml/);
  assert.match(reason, /Back to Planning/);
  assert.ok(!r.log.some((l) => l.startsWith('git:commit')), 'nothing was committed');
});

// ---- the lane re-run and the reused plan --------------------------------------------------------------------------------------------

test('B8d D1: after a Direct run escalates to Planned and the re-plan is approved, the writer runs AGAIN for the new plan, and the new change goes through Self-Review again', async () => {
  const sr = reviewer([PASS_MINOR, PASS_MINOR]);
  const r = rig({ selfReview: sr, extra: { lane: { enabled: () => true, thresholds: () => laneThresholds(1) } } });
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  const writes = r.writerCalls.filter((c) => !c.task?.startsWith('The code change is written and approved'));
  assert.equal(writes.length, 2, 'the writer ran for the first plan and again for the re-plan');
  assert.match(writes[1]!.plan ?? '', /Re-plan the REST of the work/, 'the second run follows the NEW plan');
  assert.equal(writes[1]!.task, undefined, 'a fresh run of the new plan, not a fix round');
  const order = r.log.filter((l) => /^(writer:first|writer:fix|plan:)/.test(l)).map((l) => l.slice(0, 12));
  assert.deepEqual(order.slice(0, 4), ['plan:first', 'writer:first', 'plan:This ti', 'writer:first'], 'plan, writer, re-plan, writer');
  assert.equal(sr.calls.length, 1, 'only the re-run change is reviewed (the first change was replaced before its review)');
});

test('B8d D1: an already-approved plan reused from an earlier run with ONE sub-plan in ONE repo also enters Direct; a reused multi-sub-plan plan stays Planned', async () => {
  const ticket = { title: 'Add a thing', description: 'Acceptance criteria:\nACC-1: There is a thing.' };
  const reused = async (structured: unknown) => {
    const memory = new MemoryRunMemory();
    await memory.write('ABC-123', { ticket: ticketHash(ticket), research: '', plan: STRUCTURED.plan, planApproved: true, planStructured: structured as never });
    const r = rig({ extra: { memory, lane: { enabled: () => true, thresholds: () => laneThresholds(8) } } });
    assert.equal((await r.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
    assert.equal(r.planCalls.length, 0, 'the plan was reused, not written');
    return r;
  };
  const one = await reused(STRUCTURED);
  assert.ok(one.traces.some((t) => /Lane: Direct/.test(t)), 'a reused single-sub-plan plan is a Direct run');
  const sub = (id: string) => ({ id, dependsOn: [], agent: 'Default', model: 'Default', items: STRUCTURED.items, capabilities: ['edit.worktree'], criteria: [1] });
  const two = await reused({ ...STRUCTURED, subPlans: [sub('x'), sub('y')] });
  assert.ok(!two.traces.some((t) => /Lane: Direct/.test(t)), 'a reused multi-sub-plan plan is not Direct');
});

// ---- the ONE loop: every writer re-entry passes Self-Review again before any later step ---------------------------------------------

import { restartForChecksFlow } from '../../cockpit/fixChecksRestart.js';
import { backToPlanning } from '../../cockpit/backToPlanning.js';
import type { SuiteConfig } from './checkTools.js';

// Tests is the writing side now (Development -> Tests -> Self-Review): the later steps are the ones after the gate
const LATER_STEPS = ['validation', 'checks', 'docs', 'commit-push', 'pr'];
/** Every place in the run's event log where a writer round that CHANGED something was followed by a later step with no Self-Review in between. */
function unreviewedMoves(log: string[]): string[] {
  const bad: string[] = [];
  let pending: string | undefined;
  for (const l of log) {
    if (l.startsWith('writer:applied')) pending = l;
    else if (l === 'review') pending = undefined;
    else if (pending) {
      const m = /^trace:\[jobs-devagent\] step ([a-z-]+)/.exec(l);
      if (m && LATER_STEPS.includes(m[1]!)) {
        bad.push(`${pending} then ${m[1]}`);
        pending = undefined;
      }
    }
  }
  return bad;
}

interface LoopOpts {
  /** What the Tests step's first writer round does (default: nothing to add). */
  testsWrite?: 'applied' | 'nothing';
  /** Checks fail until a writer fix round ran. */
  failChecksOnce?: boolean;
  /** The first commit is rejected by a hook. */
  hookOnce?: boolean;
  /** The first Development round carries a refused action. */
  refuseFirst?: boolean;
  /** The Tests step runs a configured suite and its validator finds a blocking problem once. */
  validatorOnce?: boolean;
  lane?: boolean;
}
function loopRig(o: LoopOpts = {}) {
  const sr = reviewer([PASS_MINOR]);
  const review = sr.review.bind(sr);
  const holder: { r?: Rig } = {};
  const reviews = { n: 0 };
  sr.review = async (input) => {
    holder.r!.log.push('review');
    reviews.n++;
    return review(input);
  };
  let fixed = false;
  let firstDone = false;
  const engine = {
    async run(input: DevAgentInput): Promise<DevAgentResult> {
      const r = holder.r!;
      if (input.task?.startsWith('The code change is written and approved')) {
        if (o.testsWrite !== 'applied') return { kind: 'nothing', message: 'covered' };
        r.log.push('writer:applied:tests');
        r.git.dirty(['src/a.ts', 'src/a.test.ts']);
        return { kind: 'applied', summary: 'Tests.', files: [{ path: 'src/a.test.ts', added: 3, removed: 0 }], uncommitted: ['src/a.ts', 'src/a.test.ts'] };
      }
      const first = !firstDone;
      firstDone = true;
      if (!first) fixed = true;
      r.log.push(`writer:applied:${first ? 'dev' : 'fix'}`);
      r.git.dirty(o.lane ? ['src/a.ts', 'src/b.ts'] : ['src/a.ts']);
      const note = o.refuseFirst && first ? REFUSED_NOTE : undefined;
      return { kind: 'applied', summary: 'Did it.', files: [{ path: 'src/a.ts', added: 1, removed: 0 }, ...(o.lane ? [{ path: 'src/b.ts', added: 2, removed: 0 }] : [])], uncommitted: ['src/a.ts'], ...(note ? { actions: [{ action: { tool: 'jobs_awsWrite', createRef: 3, args: {} }, status: 'refused' as const, reason: 'no', back: true }], actionNote: note } : {}) };
    },
  };
  const checks = {
    runner: { run: async () => ({ code: o.failChecksOnce && !fixed ? 1 : 0, output: o.failChecksOnce && !fixed ? 'FAIL: 1 failing' : 'ok', timedOut: false, ms: 1 }) },
    root: '/repo',
    commands: async () => (o.validatorOnce ? { configured: true as const, lint: [], suites: [{ kind: 'unit', command: 'npm test' }] as SuiteConfig[], source: 'the setup configuration' } : { test: 'npm test', source: 'the repo profile' }),
    checkout: () => ({ cwd: '/repo', addDirs: [] }),
  };
  let validations = 0;
  const testValidator = o.validatorOnce
    ? { validate: async () => (++validations === 1 ? { ok: true as const, verdict: 'fix' as const, findings: [{ severity: 'blocking' as const, file: 'src/a.test.ts', line: 1, problem: 'asserts nothing', fix: 'assert it' }], criteria: [{ n: 1, met: false }], summary: 'weak' } : { ok: true as const, verdict: 'pass' as const, findings: [], criteria: [{ n: 1, met: true }], summary: 'proven' }) }
    : undefined;
  const r = rig({ selfReview: sr, extra: { engine, checks, ...(testValidator ? { testValidator } : {}), ...(o.lane ? { lane: { enabled: () => true, thresholds: () => laneThresholds(1) } } : {}) } });
  holder.r = r;
  if (o.hookOnce) {
    let rejected = false;
    const commit = r.git.port.commit.bind(r.git.port);
    r.git.port.commit = async (...a: Parameters<typeof commit>) => {
      if (!rejected) {
        rejected = true;
        r.log.push('git:commit-rejected');
        return { ok: false as const, message: 'hook: lint-staged: eslint found 1 error in src/a.ts' } as never;
      }
      return commit(...a);
    };
  }
  return { r, sr, reviews };
}

test('A CI- or docs-only change runs no test suite in Tests, and Checks does not run them either', async () => {
  const ran: string[] = [];
  const checks = {
    runner: { run: async (c: string) => (ran.push(c), { code: 0, output: 'ok', timedOut: false, ms: 1 }) },
    root: '/repo',
    commands: async () => ({ configured: true as const, lint: [], suites: [{ kind: 'unit', command: 'yarn test:ci' }, { kind: 'e2e', command: 'yarn test:e2e', device: true }] as SuiteConfig[], source: 'the setup configuration' }),
    checkout: () => ({ cwd: '/repo', addDirs: [] }),
  };
  const holder: { r?: Rig } = {};
  const engine = {
    async run(input: DevAgentInput): Promise<DevAgentResult> {
      if (input.task?.startsWith('The code change is written and approved')) return { kind: 'nothing', message: 'covered' };
      holder.r!.git.dirty(['docs/ci.md']);
      return { kind: 'applied', summary: 'Say how CI installs openssl.', files: [{ path: 'docs/ci.md', added: 3, removed: 0 }], uncommitted: ['docs/ci.md'] };
    },
  };
  const r = rig({ extra: { engine, checks } });
  holder.r = r;
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.equal(out.kind, 'delivered', JSON.stringify(out));
  assert.deepEqual(ran.filter((c) => /yarn test/.test(c)), [], 'no suite ran');
  assert.ok(r.traces.some((l) => /tests: the change touches only files no test suite runs \(docs\/ci\.md\), so the 2 suite\(s\) are not run/.test(l)), r.traces.join('\n'));
  assert.ok(r.traces.some((l) => /checks skipped: unit `yarn test:ci`: not run, the change touches no file a test suite runs/.test(l)), r.traces.join('\n'));
});

test('A resume does not review the same change again (the earlier review stands); a changed change is reviewed, with the earlier rounds kept', async () => {
  const memory = new MemoryRunMemory();
  const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n+export const n = 1;';
  const ui = new FakeUi(true);
  ui.by['validate'] = false;
  const sr1 = reviewer([PASS_MINOR]);
  const r1 = rig({ selfReview: sr1, ui, extra: { memory } });
  r1.git.port.pendingDiff = async () => DIFF;
  assert.equal((await r1.session.run({ ticketKey: 'ABC-123' })).kind, 'uncommitted', 'stopped by you at Validation');
  assert.equal(sr1.calls.length, 1);
  const sr2 = reviewer([PASS_MINOR]);
  const r2 = rig({ selfReview: sr2, extra: { memory } });
  r2.git.port.pendingDiff = async () => DIFF;
  assert.equal((await r2.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
  assert.equal(sr2.calls.length, 0, 'the same change is not reviewed again');
  assert.ok(r2.traces.some((l) => /this exact change was reviewed earlier against the same plan and ticket \(it passed\); it is not reviewed again/.test(l)), r2.traces.join('\n'));
  assert.match(r2.ui.asked('validate')[0]!.detail, /Self-Review \(an earlier run, same change\): passed\./);
  const memory3 = new MemoryRunMemory();
  const r3a = rig({ selfReview: reviewer([PASS_MINOR]), ui: Object.assign(new FakeUi(true), { by: { validate: false } }), extra: { memory: memory3 } });
  r3a.git.port.pendingDiff = async () => DIFF;
  await r3a.session.run({ ticketKey: 'ABC-123' });
  const sr3 = reviewer([PASS_MINOR]);
  const r3 = rig({ selfReview: sr3, extra: { memory: memory3 } });
  r3.git.port.pendingDiff = async () => `${DIFF}\n+export const m = 2;`;
  await r3.session.run({ ticketKey: 'ABC-123' });
  assert.equal(sr3.calls.length, 1, 'a changed change is reviewed');
  assert.ok(r3.traces.some((l) => /the change differs from the one reviewed earlier; that review's 1 round\(s\) are kept/.test(l)), r3.traces.join('\n'));
});

test('A hook that refuses the commit message or the branch name is not sent to the writer; the run says what to change', async () => {
  for (const [said, what] of [['commitlint: subject may not be empty [subject-empty]', /jobs\.git\.commitMessage/], ['Invalid branch name: agents/x. Branch name must follow <type>/ABC-<n>-<desc>', /jobs\.git\.branchPattern/]] as const) {
    const r = rig();
    r.git.port.commit = async () => ({ ok: false as const, message: said }) as never;
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(out.kind, 'commit_failed', JSON.stringify(out));
    assert.match((out as { hook: string }).hook, what);
    assert.deepEqual(r.log.filter((l) => l === 'writer:fix'), [], 'no writer round');
  }
});

test('A test failure Tests already gave its writer rounds to, on the same change, goes to you from Checks, not to the writer again', async () => {
  const checks = {
    runner: { run: async () => ({ code: 1, output: 'FAIL: 1 failing', timedOut: false, ms: 1 }) },
    root: '/repo',
    commands: async () => ({ configured: true as const, lint: [], suites: [{ kind: 'unit', command: 'npm test' }] as SuiteConfig[], source: 'the setup configuration' }),
    checkout: () => ({ cwd: '/repo', addDirs: [] }),
  };
  const r = rig({ extra: { checks } });
  const out = await r.session.run({ ticketKey: 'ABC-123' });
  assert.notEqual(out.kind, 'checks_failed', JSON.stringify(out));
  assert.equal(r.log.filter((l) => l === 'writer:fix').length, 2, 'the two rounds of the Tests step, none from Checks');
  assert.ok(r.traces.some((l) => /checks: the tests check fails on the same change Tests already gave its writer rounds to; asking you instead of the writer/.test(l)), r.traces.join('\n'));
});

const ONE_LOOP_KINDS: [string, LoopOpts, RegExp][] = [
  ['a fix round after failing Checks', { failChecksOnce: true }, /writer:applied:fix/],
  ["the Tests step's first writer round", { testsWrite: 'applied' }, /writer:applied:tests/],
  ['a Tests-step fix round after the validator found a blocking problem', { validatorOnce: true, testsWrite: 'applied' }, /writer:applied:tests[\s\S]*writer:applied:fix/],
  ['a commit-hook retry', { hookOnce: true }, /git:commit-rejected[\s\S]*writer:applied:fix/],
  ['a refused Developer action (B8c)', { refuseFirst: true }, /writer:applied:fix/],
  ['the lane re-run (B8d D1)', { lane: true }, /writer:applied:dev[\s\S]*writer:applied:fix/],
];
for (const [name, opts, shape] of ONE_LOOP_KINDS) {
  test(`B8d D2: ${name}: Self-Review runs again before any later step`, { timeout: 60_000 }, async () => {
    const { r, reviews } = loopRig(opts);
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    assert.ok(out.kind === 'delivered' || out.kind === 'checks_failed' || out.kind === 'uncommitted', JSON.stringify(out));
    assert.match(r.log.join('\n'), shape, 'the re-entry this test is about really happened');
    assert.deepEqual(unreviewedMoves(r.log), [], `a writer's change reached a later step unreviewed\n${r.log.join('\n')}`);
    // The Tests step's own writer rounds come before the gate: the one review reads them all
    assert.ok(reviews.n >= 2 || name.includes('lane') || name.includes('Tests'), `reviewed again after the re-entry (${reviews.n})`);
  });
}

test('B8d D2: Fix it (fixChecksRestart) restarts Development with the task, and the change it writes is self-reviewed before Validation', { timeout: 60_000 }, async () => {
  const { r, reviews } = loopRig();
  const started: Promise<unknown>[] = [];
  const handled = await restartForChecksFlow(
    {
      worktrees: async () => ({ 'acme/app': '/wt' }),
      branchOf: async () => 'feature/x',
      running: () => false,
      waitEnded: async () => true,
      replaceGate: () => undefined,
      checkRuns: async () => ({ check_runs: [] }),
      scan: async () => false,
      recordPlan: async () => undefined,
      start: (task) => void started.push(r.session.run({ ticketKey: 'ABC-123', task })),
      say: () => undefined,
      trace: () => undefined,
      note: () => undefined,
      withBusy: async (_l, work) => void (await work()),
    },
    { repo: 'acme/app', number: 7, title: 'T', headRef: 'feature/x', failingChecks: ['build'] } as never,
    'ABC-123',
    'PR 7',
  );
  assert.equal(handled, true);
  await Promise.all(started);
  assert.ok(reviews.n >= 1, 'the fix was reviewed');
  assert.deepEqual(unreviewedMoves(r.log), []);
});

test('B8d D2: Back to Planning (backToPlanning) re-plans, and the change the new plan writes is self-reviewed before Validation', { timeout: 60_000 }, async () => {
  const { r, reviews } = loopRig();
  const started: Promise<unknown>[] = [];
  const said = await backToPlanning(
    { key: 'ABC-123', words: 'split it in two', keepChange: true },
    { replace: () => undefined, running: () => false, wait: async () => undefined, memory: new MemoryRunMemory(), store: new MemoryPlanStore(), removePlanFile: async () => undefined, worktrees: async () => [], resetWorktree: async () => ({ said: 'reset' }), start: (input) => void started.push(r.session.run(input)) },
  );
  assert.match(said, /back to Planning/);
  await Promise.all(started);
  assert.ok(r.log.some((l) => l.startsWith('plan:')), 're-planned');
  assert.ok(reviews.n >= 1, 'the change was reviewed');
  assert.deepEqual(unreviewedMoves(r.log), []);
});

test('B8d D2: the guard itself: unreviewedMoves finds a writer round followed by a later step with no review (the helper is not vacuous)', () => {
  assert.deepEqual(unreviewedMoves(['writer:applied:dev', 'trace:[jobs-devagent] step self-review', 'review', 'trace:[jobs-devagent] step validation']), []);
  assert.deepEqual(unreviewedMoves(['writer:applied:fix', 'trace:[jobs-devagent] step checks']), ['writer:applied:fix then checks']);
});

test('A change of tests only says so in the PR, naming the plan\'s code files read as they are', async () => {
  const { prNotes } = await import('./session.js');
  assert.deepEqual(prNotes(undefined, ['src/app/page.tsx', 'src/app/page.spec.tsx'], ['src/app/page.tsx']), []);
  const [note] = prNotes(undefined, ['src/app/user-management/page.spec.tsx', 'cypress/e2e/users.cy.ts'], ['src/app/user-management/page.tsx', 'src/app/user-management/page.spec.tsx']);
  assert.match(note!, /^Test-only change: no production code changes here\. The code the criteria need is already on the base branch \(`src\/app\/user-management\/page\.tsx`, read as it is\)/);
});
