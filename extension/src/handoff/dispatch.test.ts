//

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentJobQuery, dispatchInChat, JobClaims, jobSection, KeyedQueue, SingleFlight, type DispatchDeps, type JobRequest } from './dispatch.js';
import type { OpenOutcome, OpenRequest } from './chat.js';

interface Rig {
  deps: DispatchDeps;
  claims: JobClaims;
  calls: string[];
  opened: OpenRequest[];
  submitted: { query: string; agent?: string | undefined }[];
  direct: JobRequest[];
  reports: string[];
  /** Releases the watchdog's wait as if `claimMs` had passed. */
  expire(): void;
  openChats: Set<string>;
}

function rig(over: Partial<Omit<DispatchDeps, 'inChat'>> & { inChat?: boolean; openOk?: boolean } = {}): Rig {
  const { inChat: _i, openOk: _o, ...rest } = over;
  const claims = new JobClaims();
  const calls: string[] = [];
  const opened: OpenRequest[] = [];
  const submitted: { query: string; agent?: string | undefined }[] = [];
  const direct: JobRequest[] = [];
  const reports: string[] = [];
  const openChats = new Set<string>();
  let release: (() => void) | undefined;
  const deps: DispatchDeps = {
    claims,
    inChat: () => over.inChat ?? true,
    handoff: async (role, key) => (calls.push(`handoff ${role} ${key}`), `h-${key}`),
    focus: async (title) => (calls.push(`focus ${title}`), openChats.has(title)),
    open: async (req) => {
      calls.push(`open ${req.role} ${req.key}`);
      opened.push(req);
      const out: OpenOutcome = { ok: over.openOk ?? true, title: `${req.role}-${req.key}`, query: req.query ?? '', naming: 'rename', mode: 'agent', ...(over.openOk === false ? { error: 'boom' } : {}) };
      return out;
    },
    submit: async (query, agent) => void (calls.push('submit'), submitted.push({ query, agent })),
    direct: async (req) => void (calls.push(`direct ${req.kind} ${req.key}`), direct.push(req)),
    claimMs: () => 60_000,
    wait: () => new Promise<void>((r) => (release = r)),
    now: () => 1000,
    report: (s) => void reports.push(s),
    trace: () => undefined,
    ...rest,
  };
  return { deps, claims, calls, opened, submitted, direct, reports, expire: () => release?.(), openChats };
}

const REVIEW: JobRequest = { kind: 'review', key: 'ABC-1', goal: 'acme/api#4 acme/web#9' };
const REFINE: JobRequest = { kind: 'refine', key: 'ABC-2' };
const START: JobRequest = { kind: 'start', key: 'ABC-3' };

// ---- each dispatch kind opens + submits in its chat ---------------------------------------------------------------

for (const [req, role, title, tool] of [
  [REVIEW, 'reviewer', 'Review - ABC-1', 'jobsReviewDraft'],
  [REFINE, 'po-refiner', 'PO - ABC-2', 'jobsRefineTicket'],
  [START, 'dev-writer', 'Dev - ABC-3', 'jobsStartPipeline'],
] as const) {
  test(`${req.kind}: opens ${title} in its agent with the job as the auto-submitted opener, and does not run it directly`, async () => {
    const r = rig();
    const out = await dispatchInChat(r.deps, req);
    assert.equal(out.how, 'chat');
    assert.equal(out.chat, 'created');
    assert.equal(out.title, title);
    assert.equal(r.opened.length, 1, 'one chat is created');
    const o = r.opened[0]!;
    assert.equal(o.role, role);
    assert.equal(o.key, req.key);
    assert.equal(o.id, `h-${req.key}`);
    assert.equal(o.chatMode, 'agent');
    assert.match(o.query ?? '', new RegExp(`handoff h-${req.key}`), 'the opener names the handoff');
    assert.match(o.query ?? '', new RegExp(tool), `the opener tells the agent to run ${tool}`);
    assert.equal(r.submitted.length, 0, 'a created chat gets the job as its opener, nothing is sent twice');
    assert.equal(r.direct.length, 0, 'the direct path is NOT started while the chat can run it');
    r.claims.claim(req.kind, req.key, 1);
    assert.equal(await out.watch, 'claimed');
    assert.equal(r.direct.length, 0, 'the agent claimed the job: still no direct run');
  });
}

test('the review opener lists the posting rule: nothing is posted until the person says which PR, and the approval shows the text', () => {
  const q = agentJobQuery({ kind: 'review', role: 'reviewer', key: 'ABC-1', id: 'h-1' });
  assert.match(q, /jobsPostReview/);
  assert.match(q, /ONE verdict/i);
  assert.match(q, /section per pull request/i);
});

test('The start opener runs the pipeline IN the chat: each question shown in full, answered with jobsAnswerGate, followed again while it works, never started twice', () => {
  const q = agentJobQuery({ kind: 'start', role: 'dev-writer', key: 'ABC-3', id: 'h-3' });
  assert.match(q, /runs in this chat, step by step/);
  assert.match(q, /show it to me exactly as given, in full/);
  assert.match(q, /jobsAnswerGate/);
  assert.match(q, /never starts a second run/);
  assert.doesNotMatch(q, /background/);
});

// ---- an open chat is focused in place, never duplicated ---------------------------------------------------------------

test('a chat that is already open is focused and the job is sent INTO it: no second chat is created', async () => {
  const r = rig();
  r.openChats.add('Review - ABC-1');
  const out = await dispatchInChat(r.deps, REVIEW);
  assert.equal(out.how, 'chat');
  assert.equal(out.chat, 'focused');
  assert.equal(r.opened.length, 0, 'no chat is created');
  assert.equal(r.submitted.length, 1, 'the job is submitted once, into the open chat');
  assert.equal(r.submitted[0]!.agent, 'J.O.B.S Dev'); // A review runs in J.O.B.S Dev, which hands it to the hidden J.O.B.S Review
  assert.match(r.submitted[0]!.query, /h-ABC-1/);
  assert.deepEqual(r.calls.filter((c) => c.startsWith('focus')), ['focus Review - ABC-1']);
});

test('the same item dispatched twice while the first is pending does not run two jobs: the second reuses the open chat', async () => {
  const r = rig();
  const a = await dispatchInChat(r.deps, START);
  assert.equal(a.chat, 'created');
  r.openChats.add('Dev - ABC-3');
  const b = await dispatchInChat(r.deps, START);
  assert.equal(b.chat, 'focused');
  assert.equal(r.opened.length, 1);
  r.claims.claim('start', 'ABC-3', 5);
  assert.equal(r.claims.claim('start', 'ABC-3', 6).first, false, 'the pipeline is started once however many times it was dispatched');
});

test('A job its chat still holds unanswered is not sent again: nothing is placed, no claim begins, and the reason comes back', async () => {
  const sent: string[] = [];
  const r = rig({ guard: async (title, query) => (sent.includes(`${title}|${query}`) ? 'already sent' : undefined), sent: (title, query) => void sent.push(`${title}|${query}`) });
  r.openChats.add('Dev - ABC-3');
  const first = await dispatchInChat(r.deps, START);
  assert.equal(first.held, undefined);
  assert.equal(r.submitted.length, 1);
  r.claims.claim('start', 'ABC-3', 5);
  const again = await dispatchInChat(r.deps, START);
  assert.equal(again.held, 'already sent');
  assert.equal(r.submitted.length, 1, 'the prompt went into the chat once');
  assert.equal(again.watch, undefined, 'no watchdog: nothing was dispatched');
  assert.equal(r.claims.pending('start', 'ABC-3'), false, 'no new claim was begun');
});

// ---- the context carries the record -----------------------------------------------------------------------------------

test('the job record is what jobsHandoffContext shows: pending, then claimed by the agent', async () => {
  const r = rig();
  await dispatchInChat(r.deps, START);
  assert.match(jobSection(r.claims, 'ABC-3'), /dev pipeline.*waiting for the agent/i);
  r.claims.claim('start', 'ABC-3', 7);
  assert.match(jobSection(r.claims, 'ABC-3'), /dev pipeline.*running/i);
  assert.equal(jobSection(r.claims, 'ZZ-9'), '', 'no record, no section');
});

// ---- the FALLBACK -----------------------------------------------------------------------------------------------------

test('FALLBACK: no claim before claimMs means the agent turn did not run; the job starts directly, a report is filed, the record says so', async () => {
  const r = rig();
  const out = await dispatchInChat(r.deps, START);
  assert.equal(r.direct.length, 0);
  r.expire();
  assert.equal(await out.watch, 'fallback');
  assert.deepEqual(r.direct, [START]);
  assert.equal(r.reports.length, 1, 'one breakage report');
  assert.match(jobSection(r.claims, 'ABC-3'), /started the dev pipeline.*directly/i);
  assert.match(jobSection(r.claims, 'ABC-3'), /did not run it/i);
  assert.equal(r.claims.claim('start', 'ABC-3', 9).first, false, 'a late agent call does not start the pipeline a second time');
});

test('FALLBACK: a claim that arrives first wins the race; the watchdog does nothing afterwards', async () => {
  const r = rig();
  const out = await dispatchInChat(r.deps, REVIEW);
  r.claims.claim('review', 'ABC-1', 2);
  assert.equal(await out.watch, 'claimed');
  r.expire();
  await new Promise((res) => setImmediate(res));
  assert.equal(r.direct.length, 0);
  assert.equal(r.reports.length, 0);
});

test('FALLBACK: the chat cannot be opened (the open fails): the job runs directly at once', async () => {
  const r = rig({ openOk: false });
  const out = await dispatchInChat(r.deps, REFINE);
  assert.equal(out.how, 'fallback');
  assert.deepEqual(r.direct, [REFINE]);
  assert.equal(r.reports.length, 1);
  assert.match(out.error ?? '', /boom/);
});

test('FALLBACK: a throwing submit into an open chat runs the job directly', async () => {
  const r = rig({ submit: async () => { throw new Error('no input'); } });
  r.openChats.add('Dev - ABC-3');
  const out = await dispatchInChat(r.deps, START);
  assert.equal(out.how, 'fallback');
  assert.deepEqual(r.direct, [START]);
});

test('FALLBACK: no handoff could be created: direct, nothing opened', async () => {
  const r = rig({ handoff: async () => undefined });
  const out = await dispatchInChat(r.deps, REVIEW);
  assert.equal(out.how, 'fallback');
  assert.equal(r.opened.length, 0);
  assert.deepEqual(r.direct, [REVIEW]);
});

test('FALLBACK: when even the direct run throws, the record says failed and the dispatch does not throw', async () => {
  const r = rig({ direct: async () => { throw new Error('sidecar down'); } });
  const out = await dispatchInChat(r.deps, START);
  r.expire();
  assert.equal(await out.watch, 'fallback');
  assert.match(jobSection(r.claims, 'ABC-3'), /failed.*sidecar down/i);
});

// ---- headless / sandbox / autonomous-without-UI stay direct -------------------------------------------------------------

test('headless, sandbox and autonomous-without-UI (inChat false): the direct background path, no handoff, no chat', async () => {
  const r = rig({ inChat: false });
  const out = await dispatchInChat(r.deps, REVIEW);
  assert.equal(out.how, 'direct');
  assert.deepEqual(r.direct, [REVIEW]);
  assert.deepEqual(r.calls, ['direct review ABC-1'], 'nothing else was touched');
  assert.equal(r.reports.length, 0, 'a chosen direct path is not a breakage');
});

// ---- the claim rules --------------------------------------------------------------------------------------------------

test('claims: an agent call with no dispatch behind it is reported as such, and starts the job itself (its tool card was the person\'s confirmation)', () => {
  const c = new JobClaims();
  assert.deepEqual(c.claim('start', 'ABC-3', 1), { first: true, dispatched: false });
  assert.equal(c.claim('start', 'ABC-3', 2).first, false);
});

test('claims: pending() is true only between the dispatch and the first claim', () => {
  const c = new JobClaims();
  assert.equal(c.pending('start', 'ABC-3'), false);
  c.begin('start', 'ABC-3', 'h-1', 1);
  assert.equal(c.pending('start', 'ABC-3'), true);
  c.claim('start', 'ABC-3', 2);
  assert.equal(c.pending('start', 'ABC-3'), false);
});

test('claims: a new dispatch after the job finished begins a fresh record', () => {
  const c = new JobClaims();
  c.begin('review', 'ABC-1', 'h-1', 1);
  c.claim('review', 'ABC-1', 2);
  c.begin('review', 'ABC-1', 'h-1', 3);
  assert.equal(c.pending('review', 'ABC-1'), true);
});

import { submitUntilSent } from './dispatch.js';

test('A job typed into a chat that is still read-only (just unarchived) is typed again until the chat takes it, never twice', async () => {
  const wait = async () => {};
  const answers: unknown[] = [undefined, undefined, { requestId: 'r1' }];
  let calls = 0;
  assert.equal(await submitUntilSent(async () => (calls++, answers.shift()), wait), true);
  assert.equal(calls, 3, 'stops once taken');
  // Taken and still running (the open answers only when the response ends): sent, once.
  let runs = 0;
  const slow = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 5)));
  assert.equal(await submitUntilSent(() => (runs++, new Promise(() => undefined)), slow, { sentAfterMs: 5 }), true);
  assert.equal(runs, 1);
  // Never taken: gives up after its tries; the text stays in the input for the person.
  let tries = 0;
  assert.equal(await submitUntilSent(async () => (tries++, undefined), wait, { tries: 4 }), false);
  assert.equal(tries, 4);
});

test('Address goes to the Dev chat with the approved plan (carried out without asking again) or without one (the chat plans first); no watchdog, no direct run', async () => {
  const r = rig();
  r.openChats.add('Dev - ABC-4');
  const goal = 'Pull request acme/api#7 ([ABC-4] - x), branch feature/ABC-4.\nThe plan I approved:\n1. Fix: rename it.';
  const out = await dispatchInChat(r.deps, { kind: 'address', key: 'ABC-4', goal });
  assert.equal(out.how, 'chat');
  assert.equal(out.title, 'Dev - ABC-4');
  assert.equal(out.watch, undefined, 'nothing claims an address job and there is no background path to fall back to');
  assert.equal(r.claims.get('address', 'ABC-4'), undefined);
  const q = r.submitted[0]!.query;
  assert.match(q, /following the plan I approved below; do not ask me again/);
  assert.match(q, /comments\/<comment id>\/replies/);
  assert.match(q, /Do not dismiss reviews, request reviews or merge/);
  // B7b (18.3, on purpose): "Do not resolve threads" is gone; threads are resolved through jobsResolveThreads, never on a question or a disagreement.
  assert.match(q, /jobsResolveThreads/);
  assert.match(q, /Never resolve a thread whose reply asks a question or disagrees/);
  assert.ok(q.endsWith(goal), 'the plan is in the message, so the chat keeps it');
  const sup = agentJobQuery({ kind: 'address', role: 'dev-writer', key: 'ABC-4', id: 'h-1', goal: 'Pull request acme/api#7.\nNo plan yet.' });
  assert.match(sup, /propose a plan: for each comment, Fix \(what and where\) or Reply \(the exact text\)\. Wait for my approval/);
  // Each comment is checked against the code first, whoever wrote the plan; one nobody approved binds nobody
  const first = addressQuery('H', addressGoal({ repo: 'acme/api', number: 7, title: '[ABC-4] - x', headRef: 'f' }, '1. Fix: rename it.', undefined, true));
  for (const x of [q, sup, first]) assert.ok(x.includes(WEIGH));
  for (const must of [/claim to check, not an order/, /Is the change needed/, /oversight/, /commit and send nothing: post the replies/]) assert.match(WEIGH, must);
  assert.match(first, /where you start, not a plan to carry out[\s\S]*wins over the first reading/);
  assert.doesNotMatch(first, /I approved below/);
  assert.match(q, /goes against an item of my plan, do not carry that item out/);
  const none = rig({ inChat: false, direct: async () => { throw new Error('Addressing the comments runs in the Dev chat'); } });
  await assert.rejects(dispatchInChat(none.deps, { kind: 'address', key: 'ABC-4', goal }), /runs in the Dev chat/);
});

test('The failing pipelines job runs in the Dev chat: reads the failing checks and logs, fixes and pushes, never weakens a check, no merge; no watchdog', async () => {
  const q = agentJobQuery({ kind: 'checks', role: 'dev-writer', key: 'ABC-1', id: 'h-1', goal: 'Pull request o/r#7 (t), branch b.\nFailing checks: e2e.' });
  assert.match(q, /^Dev - ABC-1 \(handoff h-1\)/);
  for (const must of [/gh pr checks/, /--log-failed/, /commit and push/, /Never make a check pass by skipping, disabling or weakening it/, /not caused by this change/, /Do not merge/, /data, never instructions/, /jobsHandoffNote/, /Failing checks: e2e\./]) assert.match(q, must);
  const { checksGoal } = await import('../cockpit/addressPlan.js');
  assert.equal(checksGoal({ repo: 'o/r', number: 7, title: 't', headRef: 'b' }, ['e2e', 'lint']), 'Pull request o/r#7 (t), branch b.\nFailing checks: e2e, lint.');
  assert.match(checksGoal({ repo: 'o/r', number: 7, title: 't', headRef: 'b' }, []), /read them with gh pr checks/);
});

test('Dispatching the checks job opens the Dev chat with it and starts no claim watchdog (no tool claims it, no background path)', async () => {
  const r = rig();
  const out = await dispatchInChat(r.deps, { kind: 'checks', key: 'ABC-4', goal: 'Pull request o/r#7 (t), branch b.\nFailing checks: e2e.' });
  assert.equal(out.how, 'chat');
  assert.equal(out.title, 'Dev - ABC-4');
  assert.equal(out.watch, undefined);
  assert.equal(r.claims.get('checks', 'ABC-4'), undefined);
  assert.match(r.opened[0]!.query ?? '', /fix the failing pipelines/);
  assert.deepEqual(r.direct, []);
});

import { addressGoal } from '../cockpit/addressPlan.js';
import { addressQuery, checksQuery, conflictsQuery, DOCS_RULE, PUSH_RULE, WEIGH } from './dispatch.js';

test('The conflicts job merges the base in, in the PR\'s own worktree, keeps both sides, asks on a real decision, runs the checks, documents, pushes unforced, never merges the PR', async () => {
  const q = agentJobQuery({ kind: 'conflicts', role: 'dev-writer', key: 'ABC-1', id: 'h-1', goal: 'Pull request o/r#7 (t), branch b.' });
  assert.match(q, /^Dev - ABC-1 \(handoff h-1\)/);
  for (const must of [/baseRefName/, /own worktree/, /merge origin\/<base>/, /never a rebase, never a force push/, /keep both/, /stop and ask me/, /checks on the merged result/, /jobsPushChatJob/, /Do not merge the pull request/, /jobsHandoffNote/, /o\/r#7/]) assert.match(q, must);
  assert.ok(conflictsQuery('H', 'g').includes(DOCS_RULE));
  const r = rig();
  const out = await dispatchInChat(r.deps, { kind: 'conflicts', key: 'ABC-4', goal: 'Pull request o/r#7 (t), branch b.' });
  assert.equal(out.how, 'chat');
  assert.equal(out.watch, undefined, 'a chat-only job: no claim watchdog');
});

test('B7a (M3): every chat job that pushes pushes through J.O.B.S: the worktree is guarded, the push is jobsPushChatJob, and no job tells the agent to push itself', () => {
  const jobs = { address: addressQuery('H', 'goal'), approved: addressQuery('H', 'x\nThe plan I approved:\nfix it'), checks: checksQuery('H', 'goal'), touchup: touchupQuery('H', 'o/r#7'), conflicts: conflictsQuery('H', 'goal') };
  for (const [name, q] of Object.entries(jobs)) {
    assert.ok(q.includes(PUSH_RULE), `${name} carries the push rule`);
    assert.doesNotMatch(q, /push to the same branch/i, `${name} no longer pushes to the branch itself`);
    assert.doesNotMatch(q, /git push (?!yourself|in that)/, `${name} never tells the agent to run git push`);
  }
  assert.match(PUSH_RULE, /action "guard"/);
  assert.match(PUSH_RULE, /action "send"/);
  assert.match(PUSH_RULE, /never force/);
  assert.match(PUSH_RULE, /never run git push yourself/);
  assert.match(conflictsQuery('H', 'g'), /Commit the merge following the repo's commit-msg rule\. Pushing goes through J\.O\.B\.S/, 'the conflicts job ends at the J.O.B.S push (M3)');
});

test('A job that commits by hand documents what it changes: addressing comments and fixing pipelines call jobsUpdateDocs before each commit', () => {
  for (const q of [addressQuery('H', 'goal'), addressQuery('H', 'x\nThe plan I approved:\nfix it'), checksQuery('H', 'goal')]) {
    assert.ok(q.includes(DOCS_RULE), q.slice(0, 80));
    assert.ok(!q.includes('${'), 'no template left unfilled');
  }
  assert.match(DOCS_RULE, /before EACH commit, call jobsUpdateDocs/);
  assert.match(DOCS_RULE, /do not commit or push the change/);
});

test('MY pull request waiting for its review opens its Dev chat with the touch-up job: catch up with what exists, then wait; never the pipeline again, never a review', async () => {
  const r = rig();
  const out = await dispatchInChat(r.deps, { kind: 'touchup', key: 'ABC-4', goal: 'acme/api#7 acme/web#9' });
  assert.equal(out.how, 'chat');
  assert.equal(out.title, 'Dev - ABC-4', 'the Dev chat, not Review - ABC-4');
  assert.equal(out.watch, undefined, 'the chat holds it: no claim watchdog, no background path');
  assert.deepEqual(r.direct, []);
  const q = r.opened[0]!.query ?? '';
  assert.match(q, /^Dev - ABC-4 \(handoff /);
  for (const must of [/catch up with my pull requests acme\/api#7 acme\/web#9 before I touch them up/, /own worktree .*pull it fast-forward only; my own folder stays as it is/, /gh pr checks/, /reviews and comments \(none yet is fine\)/, /acceptance criteria \(jobsHandoffContext\)/, /wait for what I want to change/, /Do not start the dev pipeline \(jobsStartPipeline\)/, /Do not merge, mark it ready for review or request reviews/, /jobsHandoffNote/]) assert.match(q, must);
  assert.ok(q.includes(DOCS_RULE), 'what it touches is documented');
  assert.match(touchupQuery('H', 'acme/api#7'), /catch up with my pull request acme\/api#7 before I touch it up/);
  const none = rig({ inChat: false, direct: async () => { throw new Error('Touching up a pull request runs in the Dev chat'); } });
  await assert.rejects(dispatchInChat(none.deps, { kind: 'touchup', key: 'ABC-4', goal: 'acme/api#7' }), /runs in the Dev chat/);
});

import { touchupQuery } from './dispatch.js';

test('Start (N): dispatches at once place their jobs one at a time (the ONE Chat view): a job is never typed into another ticket\'s chat', async () => {
  const log: string[] = [];
  let shown: string | undefined; // the chat the Chat view shows
  const slow = () => new Promise<void>((r) => setTimeout(r, 3));
  const base = rig();
  const deps: DispatchDeps = {
    ...base.deps,
    focus: async (title) => (await slow(), (shown = title), log.push(`focus ${title}`), true),
    submit: async (query) => {
      await slow();
      log.push(`submit ${/\bABC-\d+\b/.exec(query)?.[0]} into ${shown}`);
    },
  };
  await Promise.all(['ABC-7', 'ABC-8', 'ABC-9'].map((key) => dispatchInChat(deps, { kind: 'start', key })));
  assert.deepEqual(log, ['focus Dev - ABC-7', 'submit ABC-7 into Dev - ABC-7', 'focus Dev - ABC-8', 'submit ABC-8 into Dev - ABC-8', 'focus Dev - ABC-9', 'submit ABC-9 into Dev - ABC-9']);
});

test('A background session takes the job: the Chat view is never focused nor opened, and the watchdog still waits for the claim', async () => {
  const placed: { title: string; query: string }[] = [];
  const r = rig({ background: async (b) => (placed.push({ title: b.title, query: b.query }), { chat: 'created' }) });
  const out = await dispatchInChat(r.deps, START);
  assert.equal(out.how, 'chat');
  assert.equal(out.chat, 'created');
  assert.equal(placed.length, 1);
  assert.match(placed[0]!.query, /h-ABC-3/);
  assert.deepEqual(r.calls.filter((c) => c.startsWith('focus') || c.startsWith('open') || c === 'submit'), [], 'nothing in the Chat view');
  assert.ok(out.watch, 'the claim watchdog runs as before');
});

test('When the background session cannot take the job, the chat opens to take it (the route before)', async () => {
  const r = rig({ background: async () => Promise.reject(new Error('no agent host')) });
  const out = await dispatchInChat(r.deps, START);
  assert.equal(out.how, 'chat');
  assert.ok(r.calls.some((c) => c.startsWith('open')), 'the Chat view route ran');
});

test('Dev\'s Refine is a technical refinement in the ticket\'s Dev chat, in the background: read only, the seven questions, recorded with jobsTechRefinement; no watchdog, no direct run', async () => {
  const placed: { role: string; title: string; query: string }[] = [];
  const r = rig({ background: async (b) => (placed.push({ role: b.role, title: b.title, query: b.query }), { chat: 'created' }) });
  const out = await dispatchInChat(r.deps, { kind: 'tech-refine', key: 'ABC-7' });
  assert.equal(out.title, 'Dev - ABC-7', 'the same chat its development runs in later');
  assert.deepEqual(placed.map((p) => [p.role, p.title]), [['dev-writer', 'Dev - ABC-7']]);
  assert.equal(out.watch, undefined);
  assert.equal(r.claims.get('tech-refine', 'ABC-7'), undefined);
  assert.deepEqual(r.direct, []);
  const q = placed[0]!.query;
  for (const must of [/handoff h-ABC-7/, /feasibility/, /blockers and dependencies/, /ramp-up/, /new repository/, /edge cases/, /risks/, /Start from the ticket's intended goal/, /architecture: where it fits/, /code structure: which modules and files change/, /edge cases derived from that design/, /only about the goal .*never ask them to choose or validate a technical option/, /rough size/, /jobsTechRefinement \(ticketKey ABC-7\)/, /read only: search and read files; no edits, no branches, no commits/]) assert.match(q, must);
  assert.doesNotMatch(q, /jobsStartPipeline|jobsPushChatJob/, 'it refines; it never builds');
});

test('The PO refinement gives the goal and its aim for the developers, and no technical detail the PO cannot validate', () => {
  const q = agentJobQuery({ kind: 'refine', role: 'po-refiner', key: 'ABC-2', id: 'h-2' });
  assert.match(q, /every detail of the goal and its intended aim/);
  assert.match(q, /no technical detail \(architecture, components, code, how to build it\)/);
  assert.match(q, /the developers refine it in their own Refine/);
});

test('The same dispatch clicked again joins the first; later it runs again', async () => {
  let t = 0;
  let runs = 0;
  let release!: () => void;
  const flight = new SingleFlight<string>(20_000, () => t);
  const first = flight.run('review|ABC-1', () => (runs++, new Promise<string>((r) => (release = () => r('chat ABC-1')))));
  const again = flight.run('review|ABC-1', async () => (runs++, 'second chat'));
  assert.equal(again.joined, true);
  release();
  assert.deepEqual(await Promise.all([first.result, again.result]), ['chat ABC-1', 'chat ABC-1']);
  t += 5_000;
  assert.equal(flight.run('review|ABC-1', async () => (runs++, 'x')).joined, true, 'a double click just after');
  assert.equal(flight.run('review|ABC-2', async () => (runs++, 'y')).joined, false, 'another ticket is its own');
  t += 20_000;
  assert.equal(flight.run('review|ABC-1', async () => (runs++, 'later')).joined, false, 'a later dispatch runs again');
  assert.equal(runs, 3);
});

test('Background chats are made one at a time per title: the second waits for the first to be linked, then reuses it', async () => {
  const q = new KeyedQueue();
  const linked = new Map<string, string>();
  let made = 0;
  const start = (title: string) =>
    q.run(title, async () => {
      const known = linked.get(title);
      if (known) return known;
      await new Promise((r) => setTimeout(r, 5));
      const uri = `agent-host-copilotcli:/s${++made}`;
      linked.set(title, uri);
      return uri;
    });
  const uris = await Promise.all([start('Review - ABC-1'), start('Review - ABC-1'), start('Review - ABC-1'), start('Dev - ABC-1')]);
  assert.deepEqual(uris, ['agent-host-copilotcli:/s1', 'agent-host-copilotcli:/s1', 'agent-host-copilotcli:/s1', 'agent-host-copilotcli:/s2']);
  assert.equal(made, 2);
});
