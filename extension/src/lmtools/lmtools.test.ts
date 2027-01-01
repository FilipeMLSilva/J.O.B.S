// E1: fake-host tests, one per tool, plus the package.json cross-check. No `vscode`, no sidecar process.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { join } from 'node:path';
import { SETUP_TOOLS } from './setupTools.js';
import { FLOW_TOOLS } from '../flows/agentTools.js';
import { ITSM_TOOLS } from './itsmTools.js';
import { ATLASSIAN_TOOLS } from './atlassianTools.js';
import { AWS_TOOLS } from './awsTools.js';
import { poLmTools } from '../po/actions/adapters.js';
import { invokeGuarded, LM_TOOLS, MAX_RESULT_CHARS, PIPELINE_RESULT_CHARS, type LmToolDeps } from './core.js';
import { setNotifyStatusProvider } from '../notify/status.js';
import { MAX_EXCHANGES, SessionLog } from './session.js';
import { buildManagedBlock } from '../wizard/globalInstructionsStep.js';
import { NoPoster, quietReviewUi } from './review.js';
import { ReviewEngine } from '../review/engine.js';

interface Host {
  deps: LmToolDeps;
  calls: { method: string; params: Record<string, unknown> }[];
  trace: string[];
}

function host(opts: { mode?: string; answers?: Record<string, unknown> } = {}): Host {
  const calls: Host['calls'] = [];
  const trace: string[] = [];
  const answers: Record<string, unknown> = {
    'control/status': { stopped: false },
    'mode/get': { mode: opts.mode ?? 'dev' },
    ...opts.answers,
  };
  const deps: LmToolDeps = {
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        calls.push({ method, params: params as Record<string, unknown> });
        if (!(method in answers)) throw new Error(`unscripted ${method}`);
        return answers[method] as T;
      },
    },
    degraded: () => ({ refusalFor: () => undefined }),
    storagePath: '/store',
    workspaceRoot: () => '/ws',
    budget: () => ({ maxModelRequestsPerRun: 7, maxModelRequestsPerDay: 70 }),
    maxContextChars: () => 1234,
    reviewDraft: async () => ({ kind: 'awaiting_approval', decisionId: 'd1' }),
    inboxRefresh: async () => ({
      fetchedAt: 0,
      errors: {},
      result: {
        mode: 'dev',
        prsHidden: null,
        counts: { prs_in: 1, prs_grouped: 1, prs_keyed: 1, prs_unlinked: 0, tickets: 1 },
        groups: [{ key: 'ABC-1', prs: [{ number: 4, title: 'Fix', url: 'u', repo: 'o/r', source: 'github' }], tickets: [], unfinished: false, flag: null }],
      },
    }),
    trace: (l) => trace.push(l),
  };
  return { deps, calls, trace };
}

const tool = (name: string) => LM_TOOLS.find((t) => t.name === name)!;

test('jobs_reviewDraft: drafts through the real review engine, draft-only: 0 decisions, 0 posts, text only', async () => {
  const h = host({ answers: { 'review/draft': { status: 'draft_only', body: 'Review of o/r#4: criterion 2 not met.' } } });
  const posts: unknown[] = [];
  let waiting = 0;
  const engine = new ReviewEngine({
    sidecar: h.deps.sidecar,
    degraded: () => undefined,
    ui: { ...quietReviewUi, approvalWaiting: () => void waiting++ },
    storagePath: '/store',
    tickets: { getTicket: async () => ({ key: 'ABC-1', title: 'T', description: '## Acceptance criteria\n- x' }) } as never,
    diffs: { diff: async () => 'diff --git a b' },
    poster: { post: async (r) => void posts.push(r) },
    budget: h.deps.budget,
    maxContextChars: h.deps.maxContextChars,
  });
  h.deps.reviewDraft = (t) => engine.review(t, { draftOnly: true });
  const out = await invokeGuarded(tool('jobs_reviewDraft'), { repo: 'o/r', number: 4, ticketKey: 'ABC-1' }, h.deps);
  assert.equal(out, 'Review of o/r#4: criterion 2 not met.', 'the draft text and nothing else');
  assert.equal(posts.length, 0, '0 posts');
  const draft = h.calls.find((c) => c.method === 'review/draft')!;
  assert.equal(draft.params.draftOnly, true, 'asks the sidecar for a draft only');
  assert.equal(h.calls.filter((c) => /^decision\//.test(c.method)).length, 0, '0 decisions raised');
  assert.equal(waiting, 0, 'no approval popup pointer');
  assert.equal(draft.params.maxModelRequestsPerRun, 7);
  assert.equal(draft.params.maxContextChars, 1234);
  assert.ok(!h.calls.some((c) => c.method === 'review/authorized' || c.method === 'review/posted'));
  await assert.rejects(new NoPoster().post({} as never));
  assert.ok(h.trace.some((l) => l.includes('jobs_reviewDraft ok')));
});

test('jobs_planTicket: renders one plan, and lists plans without a key', async () => {
  const plan = { version: 1, milestones: [{ id: 'M1', name: 'First', breakpoint: 'bp', deps: [], state: 'unstarted' }], history: [] };
  const h = host({ answers: { 'plan/get': { plan }, 'plan/list': { plans: [{ ticketId: 'ABC-1', version: 1, milestones: 1, passed: 0, needsRerun: 0 }] } } });
  assert.match(await invokeGuarded(tool('jobs_planTicket'), { ticketKey: 'ABC-1' }, h.deps), /First/);
  assert.match(await invokeGuarded(tool('jobs_planTicket'), {}, h.deps), /ABC-1/);
});

test('jobs_secretScan: reports counts and labels, never the matched text', async () => {
  const h = host({ answers: { 'review/scanSecrets': { found: true, count: 2, labels: ['GitHub token'] } } });
  const out = await invokeGuarded(tool('jobs_secretScan'), { diff: '+ ghp_secret' }, h.deps);
  assert.match(out, /2 probable secret/);
  assert.ok(!out.includes('ghp_secret'));
});

test('jobs_docsSearch: sends workspace root and shows file anchors', async () => {
  const h = host({ mode: 'po', answers: { 'docs/search': { hits: [{ file: 'a.md', heading: 'H', anchor: 'h', snippet: 'text  here' }] } } });
  const out = await invokeGuarded(tool('jobs_docsSearch'), { query: 'q' }, h.deps);
  assert.match(out, /a\.md#h/);
  assert.equal(h.calls.find((c) => c.method === 'docs/search')!.params.workspaceRoot, '/ws');
});

test('jobs_storyCheck: PO only, sends budget and cap, discards its session', async () => {
  const h = host({
    mode: 'po',
    answers: {
      'po/refineStart': {
        status: 'awaiting_answer',
        sessionId: 's1',
        progress: { answered: 0, total: 3 },
        question: { id: 'q', prompt: 'Who is the user?', context: 'ctx', options: [{ label: 'Admin', recommended: true, citation: null }] },
      },
      'po/refineDiscard': {},
    },
  });
  const out = await invokeGuarded(tool('jobs_storyCheck'), { storyText: 'As a user' }, h.deps);
  assert.match(out, /3 open question/);
  const start = h.calls.find((c) => c.method === 'po/refineStart')!;
  assert.equal(start.params.maxModelRequestsPerDay, 70);
  assert.equal(start.params.maxContextChars, 1234);
  assert.ok(h.calls.some((c) => c.method === 'po/refineDiscard'));
});

test('jobs_inbox: short grouped summary', async () => {
  const out = await invokeGuarded(tool('jobs_inbox'), {}, host().deps);
  assert.match(out, /ABC-1/);
  assert.match(out, /o\/r#4/);
});

test('jobs_archiveSearch: short hit list', async () => {
  const h = host({
    answers: { 'research/archive': { query: 'q', searched: 9, totalHits: 1, hits: [{ source: 'ledger', ticketId: 'ABC-1', runId: null, at: null, score: 1, title: 'Decided', snippet: 'a  b' }], tickets: [], notes: [] } },
  });
  const out = await invokeGuarded(tool('jobs_archiveSearch'), { query: 'q' }, h.deps);
  assert.match(out, /ABC-1: Decided/);
});

test('a result is capped, and a failing sidecar call is short text, not a throw', async () => {
  const h = host({ answers: { 'docs/search': { hits: Array.from({ length: 5 }, () => ({ file: 'f', heading: 'h', anchor: 'a', snippet: 'x'.repeat(5000) })) } } });
  assert.ok((await invokeGuarded(tool('jobs_docsSearch'), { query: 'q' }, h.deps)).length <= MAX_RESULT_CHARS + 60);
  assert.match(await invokeGuarded(tool('jobs_docsSearch'), { query: 'q' }, host().deps), /failed/);
});

test('package.json declares exactly the registered tools; costly ones confirm first', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { languageModelTools: { name: string }[] } };
  assert.deepEqual(pkg.contributes.languageModelTools.map((t) => t.name).sort(), [...LM_TOOLS, ...SETUP_TOOLS, ...FLOW_TOOLS, ...ITSM_TOOLS, ...ATLASSIAN_TOOLS, ...AWS_TOOLS, ...poLmTools(() => undefined)].map((t) => t.name).sort()); // + the three read-only AWS tools (awsTools.ts); + the three read-only Jira/Confluence tools (atlassianTools.ts); 2.3.0 S0: + the seventeen PO action tools (po/actions); + the four Setup tools (setupTools.ts)
  assert.equal(LM_TOOLS.length, 32); // + jobs_stopPipeline (stops one run; no model call, so it does not confirm); + jobs_ask (an agent's question on its item's card, answered there or in the chat; recorded for RLCD); + jobs_proveCriterion (a criterion verified outside the checker; an AI's evidence is checked by code, the person confirms their own in J.O.B.S); + jobs_techRefinement (Dev mode's Refine records the technical refinement; one comment after the person's yes on J.O.B.S's own card); + jobs_docsConfig (the Documentation settings chat reads and saves the repository's full-documentation scope; no model call); + jobs_adhocCreateTicket (its card is the approval of the one create); 2.5.1 M5b: + jobs_checkAgent (the agent checks; costs a model call per fixture, so it confirms); 2.5.1 M5a: + jobs_scaffoldAgent, jobs_agentFacts, jobs_writeAgent (the Scaffold Agent chat); 2.5.0 B7b: + jobs_resolveThreads (18.3, resolves a thread after J.O.B.S's marked reply); 2.5.0 B7a: + jobs_pushChatJob (its card is a gate of its own, so it does not confirm here); + jobs_rewindPipeline, jobs_syncPipeline; + jobs_handoffContext, jobs_handoffNote; Stage Q: + jobs_answerGate; Stage M: + jobs_startPipeline, jobs_refineTicket, jobs_postReview; caveat 4: + jobs_markCriteria; caveat 9: + jobs_adhocStatus; + jobs_updateDocs (it asks with its own cost quote)
  const askNotNeeded = new Set(['jobs_reviewDraft', 'jobs_startPipeline', 'jobs_devAgent', 'jobs_refineTicket', 'jobs_storyCheck']);
  for (const t of LM_TOOLS) if (t.costsModelCall && !askNotNeeded.has(t.name)) assert.ok(t.confirmation, `${t.name} must confirm before a model call`);
  for (const n of askNotNeeded) assert.equal(LM_TOOLS.find((t) => t.name === n)!.confirmation, undefined, n);
  assert.deepEqual(LM_TOOLS.filter((t) => t.costsModelCall && t.confirmation).map((t) => t.name).sort(), ['jobs_checkAgent', 'jobs_rewindPipeline', 'jobs_syncPipeline'], 'these still ask: a model call per fixture, or the run sent back / resumed');
  assert.deepEqual(LM_TOOLS.filter((t) => t.costsModelCall).map((t) => t.name).sort(), ['jobs_checkAgent', 'jobs_devAgent', 'jobs_refineTicket', 'jobs_reviewDraft', 'jobs_rewindPipeline', 'jobs_startPipeline', 'jobs_storyCheck', 'jobs_syncPipeline']);
});

// --- F3: jobs_sessionContext ---------------------------------------------------------------

test('jobs_sessionContext: mode, active ticket, plan and the last @jobs exchange, read only', async () => {
  const h = host({
    answers: {
      'plan/list': { plans: [{ ticketId: 'ABC-1', version: 1, milestones: 1, passed: 0, needsRerun: 0 }] },
      'plan/get': { plan: { version: 1, milestones: [{ id: 'm1', name: 'ABC-1 first step', breakpoint: 'tests pass', deps: [], state: 'pending' }], history: [] } },
    },
  });
  const log = new SessionLog();
  log.record({ at: 1, command: 'run', question: 'ABC-1', answer: 'Run ticket asks for the ticket.', tools: [], outcome: 'answered' });
  h.deps.session = log;
  const text = await invokeGuarded(tool('jobs_sessionContext'), {}, h.deps);
  assert.match(text, /Mode: Dev/);
  assert.match(text, /Active ticket: ABC-1/);
  assert.match(text, /ABC-1 first step/);
  assert.match(text, /Asked: \/run ABC-1/);
  assert.match(text, /Run ticket asks for the ticket/);
  assert.match(text, /Models by role[\s\S]*summarize: wants claude-haiku-5\.5[\s\S]*development: wants claude-sonnet-5\.5/); // Stage I
  const methods = new Set(h.calls.map((c) => c.method));
  assert.deepEqual([...methods].sort(), ['mode/get', 'plan/get', 'plan/list'], 'read only: it runs under the kill switch too, so it does not ask it');
  assert.equal(tool('jobs_sessionContext').mode, 'any', 'works in both modes');
  assert.equal(tool('jobs_sessionContext').costsModelCall, false);
});

test('jobs_sessionContext: carries the unread notification count and the autonomous state (H1)', async () => {
  setNotifyStatusProvider(() => ({ unread: 3, autonomous: true, recent: [] }));
  try {
    const h = host({ answers: { 'plan/list': { plans: [] } } });
    const text = await invokeGuarded(tool('jobs_sessionContext'), {}, h.deps);
    assert.match(text, /3 unread notifications; autonomous mode is ON/);
  } finally {
    setNotifyStatusProvider(undefined);
  }
  const quiet = await invokeGuarded(tool('jobs_sessionContext'), {}, host({ answers: { 'plan/list': { plans: [] } } }).deps);
  assert.match(quiet, /no unread notifications; autonomous mode is off/);
});

test('jobs_sessionContext: with nothing yet it says so, and the log keeps only the newest exchanges', async () => {
  const h = host({ mode: 'po', answers: { 'plan/list': { plans: [] } } });
  const text = await invokeGuarded(tool('jobs_sessionContext'), {}, h.deps);
  assert.match(text, /Mode: PO/);
  assert.match(text, /Active ticket: none/);
  assert.match(text, /No @jobs exchange yet/);
  const log = new SessionLog();
  for (let i = 0; i < 10; i++) log.record({ at: i, question: `q${i}`, answer: 'a'.repeat(5000), tools: [], outcome: 'answered' });
  assert.equal(log.recent().length, MAX_EXCHANGES);
  assert.equal(log.recent()[0]!.question, 'q4');
  assert.ok(log.recent()[0]!.answer.length <= 710);
});

test('the Copilot instructions block tells Copilot to call jobsSessionContext, and the custom agents list the tool', () => {
  assert.match(buildManagedBlock({ userPreferences: '' }), /call the jobsSessionContext tool first/);
  const agents = join(__dirname, '..', '..', '..', 'jobs-expose', 'agents');
  for (const f of ['dev.agent.md', 'po.agent.md']) assert.match(readFileSync(join(agents, f), 'utf8'), /tools:.*'jobsSessionContext'/, f);
});

// --- Stage M (M-5/M-6): the job tools of a dispatched chat ---------------------------------------------------------------

test('jobs_startPipeline: starts once, returns at once, a second call (or a call after the direct fallback) does not start it again', async () => {
  const h = host();
  const started: string[] = [];
  const seen = new Set<string>();
  h.deps.startPipeline = async (k) => (started.push(k), 'Started.');
  h.deps.claim = (_kind, key) => ({ first: !seen.has(key) && !!seen.add(key), dispatched: true });
  assert.equal(await invokeGuarded(tool('jobs_startPipeline'), { ticketKey: 'abc-1' }, h.deps), 'Started.');
  assert.match(await invokeGuarded(tool('jobs_startPipeline'), { ticketKey: 'ABC-1' }, h.deps), /already started/);
  assert.deepEqual(started, ['ABC-1']);
  assert.match(await invokeGuarded(tool('jobs_startPipeline'), { ticketKey: 'nonsense' }, h.deps), /Needs ticketKey/);
});

test('M-5 the dispatch is the consent: a pending job skips the confirmation card; An agent acting on its own asks no card either (the run asks at its gates)', () => {
  for (const [name, kind] of [['jobs_startPipeline', 'start'], ['jobs_refineTicket', 'refine']] as const) {
    const t = tool(name);
    // No card at all; the pipeline asks at each gate and the refinement before any Jira write
    assert.equal(t.confirmation, undefined, name);
    assert.ok(t.preApproved, name);
    assert.equal(t.preApproved!({ ticketKey: 'ABC-1' }, (k, key) => k === kind && key === 'ABC-1'), true, name);
    assert.equal(t.preApproved!({ ticketKey: 'ABC-1' }, () => false), false, name);
    assert.equal(t.preApproved!({ ticketKey: 'ABC-2' }, (_k, key) => key === 'ABC-1'), false, name);
  }
});

test('jobs_reviewDraft claims the review job; jobs_postReview asks in the chat (2.4.3: its card is the one question) and never posts without its dependency', async () => {
  const h = host({ answers: { 'review/draft': { status: 'draft_only', body: 'x' } } });
  const claims: string[] = [];
  h.deps.claim = (k, key) => (claims.push(`${k}:${key}`), { first: true, dispatched: true });
  await invokeGuarded(tool('jobs_reviewDraft'), { repo: 'o/r', number: 4, ticketKey: 'ABC-1' }, h.deps);
  assert.deepEqual(claims, ['review:ABC-1']);
  const post = tool('jobs_postReview');
  assert.equal(post.preApproved, undefined, 'a post is never pre-approved');
  // One question, in the chat (the exact text and verdict); autonomous mode answers it, so no card then.
  assert.equal(typeof post.confirmation, 'function');
  // Caveat 1: a review always concludes with a verdict; without one nothing is offered.
  assert.match(await invokeGuarded(post, { repo: 'o/r', number: 4, body: 'b' }, h.deps), /Needs verdict/);
  assert.match(await invokeGuarded(post, { repo: 'o/r', number: 4, body: 'b', verdict: 'approve' }, h.deps), /not available/);
  const posted: unknown[] = [];
  h.deps.postReview = async (...a) => (posted.push(a), 'Posted.');
  assert.equal(await invokeGuarded(post, { repo: 'o/r', number: 4, body: 'b', verdict: 'approve' }, h.deps), 'Posted.');
  assert.equal(await invokeGuarded(post, { repo: 'o/r', number: 4, body: 'b', verdict: 'Request changes' }, h.deps), 'Posted.');
  assert.deepEqual(posted, [['o/r', 4, 'b', 'approve', { present: false, recorded: false }], ['o/r', 4, 'b', 'request-changes', { present: false, recorded: false }]]);
});

test('Jobs_startPipeline FOLLOWS a live run instead of starting it again; jobs_answerGate carries the run on to its next step; both say what they do while they run', async () => {
  const h = host();
  const started: string[] = [];
  const followed: string[] = [];
  let live = false;
  h.deps.startPipeline = async (k) => (started.push(k), (live = true), 'Started. Next question: the plan.');
  h.deps.pipelineLive = () => live;
  h.deps.followPipeline = async (k) => (followed.push(k), `Following ${k}.`);
  assert.equal(await invokeGuarded(tool('jobs_startPipeline'), { ticketKey: 'ABC-1' }, h.deps), 'Started. Next question: the plan.');
  // A second click, a reopened chat, a repeated call: the live run is followed, never started twice.
  assert.equal(await invokeGuarded(tool('jobs_startPipeline'), { ticketKey: 'ABC-1' }, h.deps), 'Following ABC-1.');
  assert.deepEqual(started, ['ABC-1']);
  // A run that ended can be started again (the next run reuses what this one wrote: runMemory.ts).
  live = false;
  await invokeGuarded(tool('jobs_startPipeline'), { ticketKey: 'ABC-1' }, h.deps);
  assert.deepEqual(started, ['ABC-1', 'ABC-1']);
  const { GateRegistry } = await import('../devagent/pipeline/gates.js');
  const gates = new GateRegistry();
  h.deps.gates = gates;
  const g = gates.register({ runId: 'run-1', step: 'planning', repos: [{ repo: 'acme/api', files: ['the plan'] }], key: 'ABC-1', title: 'plan?', message: 'the plan' });
  const out = await invokeGuarded(tool('jobs_answerGate'), { runId: 'run-1', gateId: g.gate.gateId, action: 'approve' }, h.deps);
  assert.match(out, /^Approved the planning for acme\/api\. J\.O\.B\.S goes on\.\n\nFollowing ABC-1\.$/);
  assert.match(tool('jobs_startPipeline').invocation!({ ticketKey: 'ABC-1' }), /running the dev pipeline of ABC-1 in this chat until it needs you/);
  assert.match(tool('jobs_answerGate').invocation!({ action: 'approve' }), /answering \(approve\) and carrying the run on/);
});

test(': the pipeline tools return the next question whole (the plan), not cut at the 3 000 default', () => {
  for (const name of ['jobs_startPipeline', 'jobs_answerGate']) {
    const def = LM_TOOLS.find((t) => t.name === name)!;
    assert.equal(def.maxChars, PIPELINE_RESULT_CHARS, name);
    assert.ok(PIPELINE_RESULT_CHARS > 30_000 && PIPELINE_RESULT_CHARS > MAX_RESULT_CHARS);
  }
});

test('jobs_rewindPipeline and jobs_syncPipeline hand the chat\'s re-plan and its work done outside the pipeline to J.O.B.S; the person confirms what happens', async () => {
  const h = host();
  const asked: unknown[] = [];
  h.deps.rewindPipeline = async (i) => (asked.push(i), 'back to Planning');
  h.deps.syncPipeline = async (i) => (asked.push(i), 'adopted');
  assert.equal(await invokeGuarded(tool('jobs_rewindPipeline'), { ticketKey: 'abc-1', to: 'planning', instructions: 'take acme-app into account', repos: ['acme/acme-app', ''] }, h.deps), 'back to Planning');
  assert.equal(await invokeGuarded(tool('jobs_syncPipeline'), { ticketKey: 'ABC-1', repo: 'acme-app', worktree: '/w/app-wt' }, h.deps), 'adopted');
  assert.equal(await invokeGuarded(tool('jobs_syncPipeline'), { ticketKey: 'ABC-1', repos: ['acme/acme-app', ' ', 'acme/acme-admin'] }, h.deps), 'adopted');
  assert.deepEqual(asked, [
    { ticketKey: 'ABC-1', to: 'planning', instructions: 'take acme-app into account', repos: ['acme/acme-app'] },
    { ticketKey: 'ABC-1', repo: 'acme-app', worktree: '/w/app-wt' },
    { ticketKey: 'ABC-1', repos: ['acme/acme-app', 'acme/acme-admin'] },
  ]);
  assert.match(await invokeGuarded(tool('jobs_rewindPipeline'), { ticketKey: 'ABC-1', to: 'commit-push' }, h.deps), /^Needs to: one of research, planning/);
  const card = tool('jobs_rewindPipeline').confirmation!({ ticketKey: 'ABC-1', to: 'planning', instructions: 'take acme-app into account', repos: ['acme/acme-app'] });
  assert.equal(card.title, 'Send ABC-1 back to Planning?');
  assert.match(card.message, /closes every question of ABC-1 still pending \(as replaced\).*the planner writes a new plan with your words: "take acme-app into account"/s);
  assert.match(card.message, /works in acme\/acme-app from now on/);
  assert.match(card.message, /No code is discarded\./);
  assert.match(tool('jobs_rewindPipeline').confirmation!({ ticketKey: 'A-1', to: 'planning', discard: true }).message, /DISCARDED/);
  assert.match(tool('jobs_syncPipeline').confirmation!({ ticketKey: 'ABC-1' }).message, /Nothing is discarded\./);
});

test('jobs_rewindPipeline refuses instructions over the planner\'s limit, naming it, and sends nothing back; up to the limit they go whole', async () => {
  const h = host();
  const asked: unknown[] = [];
  h.deps.rewindPipeline = async (i) => (asked.push(i), 'back to Planning');
  const long = 'x'.repeat(8001);
  assert.match(await invokeGuarded(tool('jobs_rewindPipeline'), { ticketKey: 'ABC-1', to: 'planning', instructions: long }, h.deps), /^Refused, nothing was sent back: the instructions are 8001 characters and the planner takes at most 8000\./);
  assert.equal(asked.length, 0);
  const fits = 'y'.repeat(3500);
  assert.equal(await invokeGuarded(tool('jobs_rewindPipeline'), { ticketKey: 'ABC-1', to: 'planning', instructions: fits }, h.deps), 'back to Planning');
  assert.equal((asked[0] as { instructions: string }).instructions, fits);
});

test('jobs_techRefinement checks what the agent sends before anything is asked, and hands the checked refinement to J.O.B.S (Dev mode only)', async () => {
  const h = host();
  const got: unknown[] = [];
  h.deps.techRefinement = async (t) => (got.push(t), `posted ${t.key}`);
  assert.match(await invokeGuarded(tool('jobs_techRefinement'), { ticketKey: 'ABC-1', goal: 'g', feasibility: 'feasible' }, h.deps), /summary/);
  assert.deepEqual(got, [], 'an incomplete refinement reaches nobody');
  assert.equal(await invokeGuarded(tool('jobs_techRefinement'), { ticketKey: 'abc-1', goal: 'Members sign in once.', feasibility: 'unclear', summary: 'Depends on the auth team.', questions: ['Which login?'] }, h.deps), 'posted ABC-1');
  assert.deepEqual(got, [{ key: 'ABC-1', goal: 'Members sign in once.', feasibility: 'unclear', summary: 'Depends on the auth team.', blockers: [], prerequisites: [], edgeCases: [], risks: [], questions: ['Which login?'] }]);
  assert.equal(tool('jobs_techRefinement').mode, 'dev');
});

test('Answering a question, sending the run back or syncing it shows no second card; approving a live action and discarding code still do', async () => {
  const { prepareConfirmed } = await import('./prepareConfirm.js');
  const { gateRegistry } = await import('../devagent/pipeline/gateHub.js');
  const prep = (name: string, input: Record<string, unknown>) => prepareConfirmed(tool(name), input, {} as never, () => false);
  const tests = gateRegistry().register({ runId: 'r-q', step: 'tests', repos: [], key: 'ABC-1', title: 'suites could not run', message: '' });
  assert.equal(prep('jobs_answerGate', { runId: 'r-q', gateId: tests.gate.gateId, action: 'approve' }).confirmationMessages, undefined, '"Run the tests again" is not asked twice');
  assert.equal(prep('jobs_answerGate', { runId: 'r-q', gateId: tests.gate.gateId, action: 'revise', instructions: 'fix it' }).confirmationMessages, undefined);
  assert.equal(prep('jobs_rewindPipeline', { ticketKey: 'ABC-1', to: 'development', instructions: 'use the other pages' }).confirmationMessages, undefined, '"send it back" is not asked twice');
  assert.equal(prep('jobs_syncPipeline', { ticketKey: 'ABC-1' }).confirmationMessages, undefined);
  assert.match(prep('jobs_rewindPipeline', { ticketKey: 'ABC-1', to: 'planning', discard: true }).confirmationMessages!.message, /DISCARDED/);
  const live = gateRegistry().register({ runId: 'r-l', step: 'live', repos: [], key: 'ABC-1', title: 'aws s3 rb', message: '' });
  assert.ok(prep('jobs_answerGate', { runId: 'r-l', gateId: live.gate.gateId, action: 'approve' }).confirmationMessages, 'a live write keeps its card');
  assert.equal(prep('jobs_answerGate', { runId: 'r-l', gateId: live.gate.gateId, action: 'decline' }).confirmationMessages, undefined);
  gateRegistry().answer('r-q', tests.gate.gateId, { action: 'decline' });
  gateRegistry().answer('r-l', live.gate.gateId, { action: 'decline' });
});

test('A live action approved by its option label still shows its card', async () => {
  const { prepareConfirmed } = await import('./prepareConfirm.js');
  const { gateRegistry } = await import('../devagent/pipeline/gateHub.js');
  const live = gateRegistry().register({ runId: 'r-l2', step: 'live', repos: [], key: 'ABC-1', title: 'aws s3 rb', message: '' });
  assert.ok(prepareConfirmed(tool('jobs_answerGate'), { runId: 'r-l2', gateId: live.gate.gateId, choice: 'Approve this action' }, {} as never, () => false).confirmationMessages);
  gateRegistry().answer('r-l2', live.gate.gateId, { action: 'decline' });
});

test('A post the person already said yes to, themselves, on a J.O.B.S question that showed this text and verdict shows no card (2.5.6 B-03: the model own personApproved is not that yes)', async () => {
  const { prepareConfirmed } = await import('./prepareConfirm.js');
  const { resetPersonYes } = await import('./personYes.js');
  const { GateRegistry } = await import('../devagent/pipeline/gates.js');
  const yes = resetPersonYes();
  const prep = (extra: Record<string, unknown>) => prepareConfirmed(tool('jobs_postReview'), { repo: 'acme/api', number: 170, verdict: 'approve', body: 'Approve. Correct fix.', ...extra }, {} as never, () => false);
  assert.ok(prep({ personApproved: 'Approve with my proposed text' }).confirmationMessages, 'a yes the model wrote is asked');
  assert.ok(prep({ personApproved: 'yes, post it' }).confirmationMessages);
  assert.ok(prep({}).confirmationMessages, 'no answer from the person: asked');
  const g = new GateRegistry().register({ runId: 'ask-x', step: 'ask', repos: [], key: 'ABC-1', title: 'q', message: 'c', ask: { context: 'Approve. Correct fix. (approve)', question: 'Post it?', options: [{ id: 'y', label: 'Post it', does: 'd' }, { id: 'n', label: 'Do not post', does: 'd' }], select: 'one', kind: 'decision' } });
  yes.noteAnswer(g.gate, { action: 'choose', options: ['n'] }, 'the cockpit', Date.now());
  assert.ok(prep({}).confirmationMessages, 'a no is not a yes');
  yes.noteAnswer(g.gate, { action: 'choose', options: ['y'] }, 'the cockpit', Date.now());
  assert.equal(prep({}).confirmationMessages, undefined, 'the person own recorded yes to this text and verdict: not asked again');
  assert.ok(prep({ body: 'Another text' }).confirmationMessages, 'bound to the text');
  resetPersonYes();
});
