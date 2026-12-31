// Stage S5: the queue state engine, rule by rule and boundary by boundary. Pure: a fixed `now`, a fixed user, invented data.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ageLabel,
  buildQueue,
  CHANGES_RED_AFTER_MS,
  changesUnaddressedTooLong,
  classifyPr,
  classifyRun,
  classifyTicket,
  DAY_MS,
  hasNewCommitsSinceMe,
  isBlockedLabel,
  PIPELINES_NOT_STARTED_MS,
  PIPELINES_PENDING_MS,
  previewIgnored,
  prTicketKey,
  REVIEW_RED_AFTER_MS,
  reviewIsOverdue,
  TONE_TOKEN,
  type PrInput,
  type RunInput,
  type TicketInput,
} from './states.js';

const NOW = Date.parse('2026-10-16T12:00:00Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const ME = 'alice-dev';
const ctx = { now: NOW, me: ME };

function pr(over: Partial<PrInput> = {}): PrInput {
  return { repo: 'ghe.example.test/acme/widget-api', number: 7, title: 'Add retries', author: 'bob-dev', createdAt: ago(DAY_MS), draft: false, ci: 'passing', review: 'pending', merge: 'clean', ...over };
}
const mine = (over: Partial<PrInput> = {}): PrInput => pr({ author: ME, ...over });

function ticket(over: Partial<TicketInput> = {}): TicketInput {
  return { key: 'ABC-1', summary: 'Do a thing', status: 'To Do', assignee: null, reporter: 'rita', created: ago(DAY_MS), recent: 'added', labels: ['refine-by-devs'], sprint: false, ...over };
}

const label = (s: ReturnType<typeof classifyPr>): string => `${s.group}/${s.label}/${s.tone}`;

// ---- Needs review / Re-review ---------------------------------------------------------------------------------------------------

test('a PR with no review from you is "Needs review": Needs you, yellow, the person is its author', () => {
  const s = classifyPr(pr(), ctx);
  assert.equal(label(s), 'needs-you/Needs review/yellow');
  assert.equal(s.person, 'bob-dev');
  assert.equal(s.personRole, 'author');
  assert.equal(s.id, 'needs-review');
});

test('Needs review turns red once MORE than 3 days have passed since the PR was created: exactly 3 days is still yellow', () => {
  assert.equal(REVIEW_RED_AFTER_MS, 3 * DAY_MS);
  assert.equal(classifyPr(pr({ createdAt: ago(3 * DAY_MS - 1) }), ctx).tone, 'yellow');
  assert.equal(classifyPr(pr({ createdAt: ago(3 * DAY_MS) }), ctx).tone, 'yellow', 'exactly 3 days');
  assert.equal(classifyPr(pr({ createdAt: ago(3 * DAY_MS + 1) }), ctx).tone, 'red', 'one millisecond over');
  assert.equal(reviewIsOverdue({ createdAt: ago(3 * DAY_MS) }, NOW), false);
  assert.equal(reviewIsOverdue({ createdAt: ago(3 * DAY_MS + 1) }, NOW), true);
});

test('the age can come as whole days when the time is not known: 3 d is yellow, 4 d is red', () => {
  assert.equal(classifyPr(pr({ createdAt: undefined, ageDays: 3 }), ctx).tone, 'yellow');
  assert.equal(classifyPr(pr({ createdAt: undefined, ageDays: 4 }), ctx).tone, 'red');
});

test('new commits after your last comment or review make it "Re-review"; the red rule still counts from the PR creation', () => {
  const s = classifyPr(pr({ myActivityAt: ago(2 * DAY_MS), lastCommitAt: ago(DAY_MS) }), ctx);
  assert.equal(label(s), 'needs-you/Re-review/yellow');
  assert.equal(classifyPr(pr({ createdAt: ago(10 * DAY_MS), myActivityAt: ago(2 * DAY_MS), lastCommitAt: ago(DAY_MS) }), ctx).tone, 'red');
  assert.equal(classifyPr(pr({ createdAt: ago(3 * DAY_MS), myActivityAt: ago(2 * DAY_MS), lastCommitAt: ago(DAY_MS) }), ctx).tone, 'yellow', 'the 3 d boundary is the same for a re-review');
});

test('"new commits after your review" is strictly after: a commit at the same instant, or before, is not new', () => {
  const at = ago(DAY_MS);
  assert.equal(hasNewCommitsSinceMe({ myActivityAt: at, lastCommitAt: at }), false);
  assert.equal(hasNewCommitsSinceMe({ myActivityAt: at, lastCommitAt: ago(2 * DAY_MS) }), false);
  assert.equal(hasNewCommitsSinceMe({ myActivityAt: at, lastCommitAt: new Date(NOW - DAY_MS + 1).toISOString() }), true);
  assert.equal(hasNewCommitsSinceMe({ lastCommitAt: at }), false, 'no activity of yours');
  assert.equal(hasNewCommitsSinceMe({ myActivityAt: at }), false, 'no commit time');
  assert.equal(hasNewCommitsSinceMe({ myActivityAt: 'garbage', lastCommitAt: at }), false);
});

// ---- Reviewed / Ready to merge ----------------------------------------------------------------------------------------------------

test('you commented and nothing was pushed since: "Reviewed", Watching, green', () => {
  const s = classifyPr(pr({ myActivityAt: ago(2 * DAY_MS), lastCommitAt: ago(3 * DAY_MS) }), ctx);
  assert.equal(label(s), 'watching/Reviewed/green');
  assert.equal(s.person, 'bob-dev');
});

test('a PR you reviewed that is approved with CI passing (or no CI) is "Ready to merge"; failing or running CI keeps it "Reviewed"', () => {
  const base = { myActivityAt: ago(2 * DAY_MS), lastCommitAt: ago(3 * DAY_MS), review: 'approved' as const };
  assert.equal(label(classifyPr(pr({ ...base, ci: 'passing' }), ctx)), 'watching/Ready to merge/green');
  assert.equal(label(classifyPr(pr({ ...base, ci: 'none' }), ctx)), 'watching/Ready to merge/green');
  assert.equal(classifyPr(pr({ ...base, ci: 'failing' }), ctx).label, 'Reviewed');
  assert.equal(classifyPr(pr({ ...base, ci: 'pending' }), ctx).label, 'Reviewed');
  assert.equal(classifyPr(pr({ ...base, review: 'pending' }), ctx).label, 'Reviewed', 'not approved');
});

test('a re-review beats ready-to-merge: new commits after your review need you again even when it is approved', () => {
  const s = classifyPr(pr({ myActivityAt: ago(2 * DAY_MS), lastCommitAt: ago(DAY_MS), review: 'approved' }), ctx);
  assert.equal(s.label, 'Re-review');
});

test('a draft you have not touched is Backlog "Draft" (grey), not a review request; a draft you reviewed with new commits is still a re-review', () => {
  assert.equal(label(classifyPr(pr({ draft: true }), ctx)), 'backlog/Draft/grey');
  assert.equal(classifyPr(pr({ draft: true, myActivityAt: ago(2 * DAY_MS), lastCommitAt: ago(DAY_MS) }), ctx).label, 'Re-review');
});

test('an empty activity string means you did not touch it', () => {
  assert.equal(classifyPr(pr({ myActivityAt: '' }), ctx).label, 'Needs review');
});

// ---- Your PR ----------------------------------------------------------------------------------------------------------------------

test('your PR while its pipelines run (2.4.4: Watching, blue), "Pipelines Running"; they pass: "Waiting on reviews", green; no pipelines at all count as passed', () => {
  assert.equal(label(classifyPr(mine({ ci: 'pending' }), ctx)), 'watching/Pipelines Running/blue');
  assert.equal(label(classifyPr(mine({ ci: 'passing' }), ctx)), 'watching/Waiting on reviews/green');
  assert.equal(label(classifyPr(mine({ ci: 'none' }), ctx)), 'watching/Waiting on reviews/green');
});

test('your PR approved with CI passing is "Ready to merge" (green); approved while its pipelines still run is "Pipelines Running"', () => {
  assert.equal(label(classifyPr(mine({ review: 'approved' }), ctx)), 'watching/Ready to merge/green');
  assert.equal(label(classifyPr(mine({ review: 'approved', ci: 'pending' }), ctx)), 'watching/Pipelines Running/blue');
});

test('the pipelines fail on your PR: red, bumped to Needs you as "Pipelines Failed" (it read "CI failed")', () => {
  const s = classifyPr(mine({ ci: 'failing' }), ctx);
  assert.equal(label(s), 'needs-you/Pipelines Failed/red');
  assert.equal(s.person, ME);
  assert.equal(classifyPr(mine({ ci: 'failing', review: 'approved' }), ctx).label, 'Pipelines Failed', 'approvals do not hide a red build');
});

test('changes requested on your PR: Needs you, yellow', () => {
  const s = classifyPr(mine({ review: 'changes_requested', changesRequestedAt: ago(DAY_MS), lastCommitAt: ago(3 * DAY_MS) }), ctx);
  assert.equal(label(s), 'needs-you/Changes requested/yellow');
});

test('changes requested turns RED when unaddressed for MORE than 2 days: exactly 2 days is yellow, 2 days + 1 ms is red', () => {
  assert.equal(CHANGES_RED_AFTER_MS, 2 * DAY_MS);
  const old = ago(10 * DAY_MS);
  const at = (ms: number) => mine({ review: 'changes_requested', changesRequestedAt: ago(ms), lastCommitAt: old });
  assert.equal(classifyPr(at(2 * DAY_MS - 1), ctx).tone, 'yellow');
  assert.equal(classifyPr(at(2 * DAY_MS), ctx).tone, 'yellow');
  assert.equal(classifyPr(at(2 * DAY_MS + 1), ctx).tone, 'red');
  assert.equal(classifyPr(at(2 * DAY_MS + 1), ctx).label, 'Changes requested');
});

test('changes requested stays yellow, however old, when a commit came after the request (it was addressed); a commit at the same instant does not address it', () => {
  const asked = ago(9 * DAY_MS);
  assert.equal(classifyPr(mine({ review: 'changes_requested', changesRequestedAt: asked, lastCommitAt: ago(8 * DAY_MS) }), ctx).tone, 'yellow');
  assert.equal(classifyPr(mine({ review: 'changes_requested', changesRequestedAt: asked, lastCommitAt: asked }), ctx).tone, 'red', 'same instant is not "after"');
  assert.equal(changesUnaddressedTooLong({ changesRequestedAt: asked }, NOW), true, 'no commit time: unaddressed');
  assert.equal(changesUnaddressedTooLong({ lastCommitAt: ago(DAY_MS) }, NOW), false, 'no request time: never red');
  assert.equal(classifyPr(mine({ review: 'changes_requested' }), ctx).tone, 'yellow', 'REST fallback without times never goes red');
});

test('Blocked is red: merge conflicts, or a blocked label; "unblocked" and "not blocked" are not blocked', () => {
  assert.equal(label(classifyPr(mine({ merge: 'conflicts' }), ctx)), 'needs-you/Blocked/red');
  assert.equal(label(classifyPr(mine({ labels: ['bug', 'blocked'] }), ctx)), 'needs-you/Blocked/red');
  assert.equal(classifyPr(mine({ labels: ['status: blocked'] }), ctx).label, 'Blocked');
  assert.equal(classifyPr(mine({ labels: ['Do Not Merge'] }), ctx).label, 'Blocked');
  assert.equal(classifyPr(mine({ labels: ['blocked-by-infra'] }), ctx).label, 'Blocked');
  assert.equal(classifyPr(mine({ labels: ['unblocked'] }), ctx).label, 'Waiting on reviews');
  assert.equal(classifyPr(mine({ labels: ['not-blocked', 'Not Blocked'] }), ctx).label, 'Waiting on reviews');
  assert.equal(isBlockedLabel(['wip']), false);
  assert.equal(classifyPr(mine({ merge: 'blocked' }), ctx).label, 'Waiting on reviews', 'branch protection waiting for a review is not Blocked');
  assert.equal(classifyPr(mine({ merge: 'behind' }), ctx).label, 'Waiting on reviews');
});

test('severity when several apply on your PR: Blocked, Wiz findings, Pipelines Failed, Changes requested, Pipelines Running, then a draft\'s Pipelines Passed', () => {
  const all = { merge: 'conflicts' as const, ci: 'failing' as const, review: 'changes_requested' as const, draft: true, failingChecks: ['Wiz Scan'] };
  assert.equal(classifyPr(mine(all), ctx).label, 'Blocked');
  assert.equal(classifyPr(mine({ ...all, merge: 'clean' }), ctx).label, 'Wiz findings');
  assert.equal(classifyPr(mine({ ...all, merge: 'clean', failingChecks: ['lint'] }), ctx).label, 'Pipelines Failed');
  assert.equal(classifyPr(mine({ ...all, merge: 'clean', failingChecks: [], ci: 'passing' }), ctx).label, 'Changes requested');
  assert.equal(label(classifyPr(mine({ ...all, merge: 'clean', failingChecks: [], ci: 'pending', review: 'pending' }), ctx)), 'watching/Pipelines Running/blue');
  assert.equal(label(classifyPr(mine({ ...all, draft: false, merge: 'clean', failingChecks: [], ci: 'pending', review: 'pending' }), ctx)), 'watching/Pipelines Running/blue');
  assert.equal(label(classifyPr(mine({ draft: true, ci: 'passing' }), ctx)), 'needs-you/Pipelines Passed/green');
  assert.equal(label(classifyPr(mine({ draft: true, ci: 'none' }), ctx)), 'needs-you/No pipelines/green');
});

test('who is "you" is a case-insensitive match; with no user known, nothing is yours', () => {
  assert.equal(classifyPr(pr({ author: 'Alice-Dev', ci: 'failing' }), ctx).label, 'Pipelines Failed');
  assert.equal(classifyPr(pr({ author: 'alice-dev' }), { now: NOW, me: '' }).label, 'Needs review');
});

// ---- tickets ----------------------------------------------------------------------------------------------------------------------

test('a newly created ticket entering the backlog is "Needs refinement": Needs you, yellow, the person is its reporter', () => {
  const s = classifyTicket(ticket(), ctx);
  assert.equal(label(s), 'needs-you/Needs refinement/yellow');
  assert.equal(s.person, 'rita');
  assert.equal(s.personRole, 'reporter');
});

test('not "Needs refinement" when: already refined, in the sprint, not new, started, or done', () => {
  assert.equal(classifyTicket(ticket({ refined: true }), ctx).label, 'Backlog');
  assert.equal(classifyTicket(ticket({ sprint: true }), ctx).label, 'Backlog');
  assert.equal(classifyTicket(ticket({ recent: 'updated', labels: [] }), ctx).label, 'Backlog');
  assert.equal(classifyTicket(ticket({ recent: undefined, labels: [] }), ctx).label, 'Backlog');
  assert.equal(classifyTicket(ticket({ status: 'In Progress' }), ctx).label, 'In Progress by Other', 'Started by someone else is watched');
  assert.equal(classifyTicket(ticket({ status: 'Done' }), ctx).label, 'Backlog');
  assert.equal(classifyTicket(ticket({ reporter: undefined, assignee: 'sam' }), ctx).person, 'sam', 'no reporter: the assignee is named');
});


test('S4: a backlog ticket needs refinement when it carries the Refine by Devs tag, however old; untagged = refined; the findings of the checker never decide it', () => {
  const tagged = ticket({ recent: 'updated', labels: ['qa', 'Refine-By-Devs'] });
  assert.equal(label(classifyTicket(tagged, ctx)), 'needs-you/Needs refinement/yellow', 'tagged, and not new: it still needs refinement');
  const untagged = ticket({ labels: ['qa'], refined: false });
  assert.equal(classifyTicket(untagged, ctx).label, 'Backlog', 'untagged: refined, even though it is new and the checker has not run');
  // the checker found open questions (advice, shown as the badge): the state does not change either way
  assert.equal(classifyTicket({ ...untagged, refined: false }, ctx).label, 'Backlog');
  assert.equal(classifyTicket({ ...tagged, refined: false }, ctx).label, 'Needs refinement');
  // started or in the sprint: not refinement
  assert.equal(classifyTicket(ticket({ labels: ['refine-by-devs'], sprint: true }), ctx).label, 'Backlog');
  assert.equal(classifyTicket(ticket({ labels: ['refine-by-devs'], status: 'In Progress' }), ctx).label, 'In Progress by Other');
  // the PO's own configured name wins (jobs.po.lifecycle.labels.refineByDevs), and in statuses mode the status is the tag
  assert.equal(classifyTicket(ticket({ labels: ['needs-devs'] }), { ...ctx, refine: { mode: 'labels', name: 'needs-devs' } }).label, 'Needs refinement');
  assert.equal(classifyTicket(ticket({ labels: ['refine-by-devs'] }), { ...ctx, refine: { mode: 'labels', name: 'needs-devs' } }).label, 'Backlog');
  assert.equal(classifyTicket(ticket({ labels: [], status: 'Refine by Devs' }), { ...ctx, refine: { mode: 'statuses', name: 'Refine by Devs' } }).label, 'Needs refinement');
  assert.equal(classifyTicket(ticket({ labels: ['Refine by Devs'], status: 'To Do' }), { ...ctx, refine: { mode: 'statuses', name: 'Refine by Devs' } }).label, 'Backlog');
  // through the queue the same rule holds, and buildQueue hands its rule to every ticket
  const q = buildQueue({ now: NOW, me: { jira: ME }, tickets: [ticket({ key: 'ABC-1', labels: ['x-tag'] }), ticket({ key: 'ABC-2', labels: [] })], refine: { mode: 'labels', name: 'x-tag' } });
  assert.deepEqual(q.items.map((i) => [i.key, i.stateId]).sort(), [['ABC-1', 'needs-refinement'], ['ABC-2', 'backlog']]);
});

test('your ticket in progress is "Ongoing": Running, blue, the person is the assignee; someone else\'s (or nobody\'s) in progress is Watching, "In Progress by Other", blue', () => {
  const mineT = classifyTicket(ticket({ status: 'In Progress', assignee: 'Alice-Dev', recent: undefined, labels: [] }), ctx);
  // my started ticket is J.O.B.S's to run: "Pending Start" until its Dev chat is open, then "In Progress" (a run shows its milestone).
  assert.equal(label(mineT), 'running/Pending Start/grey');
  assert.match(mineT.reason, /J\.O\.B\.S has not started it/);
  assert.equal(label(classifyTicket(ticket({ status: 'In Progress', assignee: 'Alice-Dev', recent: undefined, labels: [], chat: true }), ctx)), 'running/In Progress/blue');
  assert.equal(mineT.person, 'Alice-Dev');
  assert.equal(mineT.personRole, 'assignee');
  assert.equal(classifyTicket(ticket({ status: 'Code Review', assignee: ME, recent: undefined, labels: [] }), ctx).label, 'Pending Start', 'review/testing statuses count as in progress, as the Ticket Viewer has it');
  const other = classifyTicket(ticket({ status: 'In Progress', assignee: 'sam', recent: undefined, labels: [] }), ctx);
  assert.equal(label(other), 'watching/In Progress by Other/blue');
  assert.equal(other.person, 'sam');
  assert.equal(other.reason, 'In Progress, assigned to sam');
  const nobody = classifyTicket(ticket({ status: 'In Review', assignee: null, reporter: 'rita', recent: undefined, labels: [] }), ctx);
  assert.equal(label(nobody), 'watching/In Progress by Other/blue');
  assert.equal(nobody.reason, 'In Review, nobody assigned');
  assert.equal(nobody.personRole, 'reporter');
  assert.equal(label(classifyTicket(ticket({ status: 'To Do', assignee: 'sam', recent: undefined, labels: [] }), ctx)), 'backlog/Backlog/grey', 'not started: still Backlog');
});

test('everything else is Backlog, grey, with the assignee (or the reporter when nobody has it)', () => {
  assert.equal(label(classifyTicket(ticket({ recent: undefined, labels: [], assignee: null }), ctx)), 'backlog/Backlog/grey');
  assert.equal(classifyTicket(ticket({ recent: undefined, labels: [], assignee: null }), ctx).person, 'rita');
  assert.equal(classifyTicket(ticket({ recent: undefined, labels: [], assignee: 'sam' }), ctx).person, 'sam');
});

// ---- J.O.B.S runs: escalation from Running ---------------------------------------------------------------------------------------

const run = (over: Partial<RunInput> = {}): RunInput => ({ key: 'ABC-9', title: 'Retry logic', status: 'running', ...over });

test('a ticket run J.O.B.S is orchestrating is Running, blue; with no stage yet it reads "Starting" (Ongoing is ad-hoc only)', () => {
  assert.equal(label(classifyRun(run(), ctx)!), 'running/Starting/blue');
});

test('/2.5.6: a question waiting in the item\'s chat is Needs input, not Stopped or Fixing; a chat that ended its turn behind a dead run reads Stopped', () => {
  const ask = { kind: 'question' as const, text: 'Retry the push?' };
  const stopped = classifyRun(run({ status: 'waiting', gate: 'stopped', stage: 'Research', chatWait: ask }), ctx)!;
  assert.equal(label(stopped), 'needs-you/Needs input/yellow');
  assert.equal(stopped.id, 'chat-asks', 'answered in the chat, not at a gate');
  assert.match(stopped.reason, /Retry the push\?/);
  assert.equal(label(classifyRun(run({ stage: 'Checks', chatWait: ask }), ctx)!), 'needs-you/Needs input/yellow', 'a running run whose chat asks');
  assert.equal(label(classifyRun(run({ stage: 'Checks', chatWait: { kind: 'idle' } }), ctx)!), 'needs-you/Stopped/yellow', 'running, nothing live, its chat idle');
  assert.equal(classifyRun(run({ stage: 'Checks', chatWait: { kind: 'idle' } }), ctx)!.id, 'chat-idle');
  assert.equal(label(classifyRun(run({ stage: 'Checks' }), ctx)!), 'running/Checking/blue', 'nothing known: still running');
  assert.equal(classifyRun(run({ status: 'waiting', gate: 'planning', chatWait: ask }), ctx)!.id, 'needs-gate', 'a pipeline question keeps its own card');
  const fixing = run({ key: undefined, id: 'agent:fix:x#1', dispatch: { agent: 'fix', number: 1 } });
  assert.equal(label(classifyRun({ ...fixing, chatWait: ask }, ctx)!), 'needs-you/Needs input/yellow');
  assert.equal(label(classifyRun({ ...fixing, chatWait: { kind: 'idle' } }, ctx)!), 'needs-you/Needs you/yellow', 'a chat job whose chat ended its turn');
  assert.equal(classifyRun({ ...fixing, dispatch: { agent: 'review' }, chatWait: { kind: 'idle' } }, ctx)!.group, 'running', 'a background review is not its chat');
  assert.equal(classifyRun({ ...fixing, dispatch: { agent: 'fix', number: 1, withYou: true }, chatWait: { kind: 'idle' } }, ctx)!.label, 'With you');
  // A delivered run whose chat asks the person afterwards is theirs again (the host passes only a question of the last day)
  assert.equal(label(classifyRun(run({ status: 'done', chatWait: ask }), ctx)!), 'needs-you/Needs input/yellow', 'a finished run whose chat asks');
  assert.equal(classifyRun(run({ status: 'done' }), ctx), null, 'a finished run with nothing asked stays history');
  assert.equal(classifyRun(run({ status: 'failed', chatWait: ask }), ctx), null, 'a failed run stays history');
});

test('A question beats a finished agent\'s ready label', () => {
  const ask = { kind: 'question' as const, text: 'Which scope do you want?' };
  const refine = run({ key: 'ABC-9', id: 'agent:refine:ABC-9', dispatch: { agent: 'refine', finished: true } });
  assert.equal(classifyRun(refine, ctx)!.label, 'Refine ready', 'nothing asked: the ready label');
  assert.equal(label(classifyRun({ ...refine, chatWait: ask }, ctx)!), 'needs-you/Needs input/yellow', 'its chat asks after the job returned');
  const review = run({ key: 'ABC-9', id: 'agent:review:ABC-9', dispatch: { agent: 'review', finished: true } });
  assert.equal(label(classifyRun({ ...review, chatWait: ask }, ctx)!), 'needs-you/Needs input/yellow');
  assert.equal(classifyRun({ ...review, chatWait: ask, dispatch: { agent: 'review', finished: true, responded: true } }, ctx), null, 'the person answered the job: gone');
  // an agent's own question (jobsAsk) beats every other state of the item, its text the reason
  for (const r of [refine, review, run({ status: 'done' }), run({ stage: 'Checks' }), run({ status: 'waiting', gate: 'stopped' }), run({ id: 'chat-1', key: undefined, adhoc: true })]) {
    const s = classifyRun({ ...r, asking: 'Ship it behind a flag?' }, ctx)!;
    assert.equal(s.id, 'needs-input', JSON.stringify(r));
    assert.equal(s.label, 'Needs input');
    assert.match(s.reason, /Ship it behind a flag\?/);
  }
  assert.equal(classifyRun({ ...run({ status: 'failed' }), asking: 'x?' }, ctx), null, 'a failed run is history');
});

test('at a human gate it bumps to Needs you, yellow: Needs decision (an approval), Needs HITL validation (validate an output), and any future gate by its name', () => {
  assert.equal(label(classifyRun(run({ status: 'waiting', gate: 'decision' }), ctx)!), 'needs-you/Needs input/yellow');
  assert.equal(label(classifyRun(run({ status: 'waiting', gate: 'hitl' }), ctx)!), 'needs-you/Needs HITL validation/yellow');
  assert.equal(classifyRun(run({ status: 'waiting' }), ctx)!.label, 'Needs input', 'waiting without a name is a decision');
  assert.equal(classifyRun(run({ gate: 'DECISION' }), ctx)!.label, 'Needs input', 'a gate on a running run still escalates; case does not matter');
  const future = classifyRun(run({ status: 'waiting', gate: 'sign-off' }), ctx)!;
  assert.equal(future.label, 'Needs sign-off');
  assert.equal(future.group, 'needs-you');
  assert.equal(future.tone, 'yellow');
});

test('when the gate clears the run returns to Running; a finished or failed run has no state', () => {
  const gated = run({ status: 'waiting', gate: 'hitl' });
  assert.equal(classifyRun(gated, ctx)!.group, 'needs-you');
  assert.equal(classifyRun({ ...gated, status: 'running', gate: undefined }, ctx)!.group, 'running');
  assert.equal(classifyRun(run({ status: 'done' }), ctx), null);
  assert.equal(classifyRun(run({ status: 'failed' }), ctx), null);
});

test('the person of a run is its assignee, else you', () => {
  assert.equal(classifyRun(run({ assignee: 'sam' }), ctx)!.person, 'sam');
  assert.equal(classifyRun(run(), ctx)!.person, ME);
});

// ---- the queue: order, counts, short fields ---------------------------------------------------------------------------------------

test('the queue is ordered by group (Needs you, Running, Watching, Backlog), red before yellow, oldest first', () => {
  const q = buildQueue({
    now: NOW,
    me: { github: ME, jira: ME },
    prs: [
      pr({ number: 1, createdAt: ago(DAY_MS) }),
      pr({ number: 2, createdAt: ago(5 * DAY_MS) }),
      pr({ number: 3, createdAt: ago(2 * DAY_MS) }),
      mine({ number: 4, ci: 'failing', createdAt: ago(DAY_MS) }),
      mine({ number: 5, ci: 'passing', createdAt: ago(DAY_MS) }),
    ],
    tickets: [ticket({ key: 'ABC-2', status: 'In Progress', assignee: ME, recent: undefined, labels: [] }), ticket({ key: 'ABC-3', recent: undefined, labels: [] })],
  });
  assert.deepEqual(
    q.items.map((i) => `${i.key}:${i.state}`),
    ['#2:Needs review', '#4:Pipelines Failed', '#3:Needs review', '#1:Needs review', 'ABC-2:Pending Start', '#5:Waiting on reviews', 'ABC-3:Backlog'],  // both reds first, the older one first; then the yellows, older first
  );
  assert.equal(q.needsYou, 4);
  assert.deepEqual(q.counts, { itsm: 0, 'needs-you': 4, running: 1, watching: 1, ready: 0, backlog: 1 });
});

test('a ticket held by a running J.O.B.S run is shown as the run, not twice; a gate on it is Needs you', () => {
  const q = buildQueue({ now: NOW, me: { jira: ME }, tickets: [ticket({ key: 'ABC-9', recent: undefined, labels: [] })], runs: [run({ status: 'waiting', gate: 'decision' })] });
  assert.deepEqual(q.items.map((i) => `${i.kind}:${i.key}:${i.state}`), ['run:ABC-9:Needs input']);
  assert.equal(q.needsYou, 1);
  const done = buildQueue({ now: NOW, me: { jira: ME }, tickets: [ticket({ key: 'ABC-9', recent: undefined, labels: [] })], runs: [run({ status: 'done' })] });
  assert.deepEqual(done.items.map((i) => i.kind), ['ticket'], 'a finished run gives the ticket back');
});

test('every item has SHORT, single-line fields (the queue never wraps): key, meta (repo · person · age), title, state; and its colour token', () => {
  const q = buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs: [pr({ createdAt: ago(4 * DAY_MS + 3 * 3_600_000) })], tickets: [ticket({ created: ago(2 * DAY_MS) })], runs: [run({ startedAt: ago(5 * 3_600_000), repo: 'ghe.example.test/acme/widget-api' })] });
  const byKind = Object.fromEntries(q.items.map((i) => [i.kind, i]));
  assert.equal(byKind.pr!.key, '#7');
  assert.equal(byKind.pr!.meta, 'acme/widget-api · bob-dev · 4 d', 'the host is dropped from the repo');
  assert.equal(byKind.pr!.state, 'Needs review');
  assert.equal(byKind.pr!.token, '--state-fault', 'four days old: red');
  assert.equal(byKind.ticket!.token, '--queue-yellow');
  assert.equal(byKind.run!.token, '--queue-blue');
  assert.equal(byKind.ticket!.meta, 'ABC · rita · 2 d');
  assert.equal(byKind.run!.meta, 'acme/widget-api · ' + ME + ' · 5 h');
  for (const i of q.items) {
    for (const f of [i.key, i.meta, i.state]) {
      assert.doesNotMatch(f, /[\r\n]/, 'no line break in a field');
      assert.ok(f.length <= 60, `${f} is short`);
    }
  }
  assert.equal(TONE_TOKEN.red, '--state-fault', 'red is the one red of the design system');
});

test('ageLabel: days, hours, now; unknown is empty', () => {
  assert.equal(ageLabel(ago(3 * DAY_MS), NOW), '3 d');
  assert.equal(ageLabel(ago(DAY_MS - 1), NOW), '23 h');
  assert.equal(ageLabel(ago(59 * 60_000), NOW), 'now');
  assert.equal(ageLabel(undefined, NOW), '');
  assert.equal(ageLabel('nonsense', NOW), '');
});

// ---- ignore patterns: before the states --------------------------------------------------------------------------------------------

const dependabot = (over: Partial<PrInput> = {}): PrInput => pr({ number: 90, author: 'dependabot[bot]', headRef: 'dependabot/npm_and_yarn/lodash-4.17.21', title: 'chore(deps): bump lodash', labels: ['dependencies'], ...over });

test('ignore comes BEFORE the states: an ignored PR is flagged, listed last, and never counted in Needs you or any group', () => {
  const q = buildQueue({ now: NOW, me: { github: ME }, prs: [dependabot(), pr({ number: 1 })], ignore: { prs: ['author:dependabot[bot]'] } });
  assert.equal(q.needsYou, 1);
  assert.deepEqual(q.counts, { itsm: 0, 'needs-you': 1, running: 0, watching: 0, ready: 0, backlog: 0 });
  assert.deepEqual(q.ignoredCount, { prs: 1, tickets: 0 });
  assert.deepEqual(q.items.map((i) => `${i.key}:${i.ignored}`), ['#1:false', '#90:true']);
});

test('PR prefixes: author:, branch: (with a glob), title: (regex), label:, repo:', () => {
  const hides = (pattern: string, p: PrInput = dependabot()): boolean => buildQueue({ now: NOW, me: { github: ME }, prs: [p], ignore: { prs: [pattern] } }).ignoredCount.prs === 1;
  assert.equal(hides('author:dependabot[bot]'), true);
  assert.equal(hides('author:Dependabot'), true, 'case does not matter; a part of the login matches');
  assert.equal(hides('author:renovate'), false);
  assert.equal(hides('branch:dependabot/*'), true);
  assert.equal(hides('branch:renovate/*'), false);
  assert.equal(hides('branch:*lodash*'), true);
  assert.equal(hides('title:/^chore\\(deps\\)/'), true);
  assert.equal(hides('title:/^feat/i'), false);
  assert.equal(hides('label:dependencies'), true);
  assert.equal(hides('label:security'), false);
  assert.equal(hides('repo:widget-api'), true);
  assert.equal(hides('repo:widget-web'), false);
});

test('ticket prefixes: project:, type:, label:, component:, status:, summary:', () => {
  const t = ticket({ key: 'OPS-12', summary: 'Rotate the certificates', status: 'Backlog', issuetype: 'Epic', labels: ['infra'], components: ['platform'], recent: undefined });
  const hides = (pattern: string): boolean => buildQueue({ now: NOW, me: { jira: ME }, tickets: [t], ignore: { tickets: [pattern] } }).ignoredCount.tickets === 1;
  assert.equal(hides('project:OPS'), true);
  assert.equal(hides('project:ABC'), false);
  assert.equal(hides('type:Epic'), true);
  assert.equal(hides('type:Bug'), false);
  assert.equal(hides('label:infra'), true);
  assert.equal(hides('component:platform'), true);
  assert.equal(hides('component:web'), false);
  assert.equal(hides('status:backlog'), true);
  assert.equal(hides('summary:certificates'), true);
  assert.equal(hides('summary:/^rotate/i'), true);
  assert.equal(hides('project:OPS || type:Epic'), true);
});

test('team: reads the Jira Team by name or id; !team:Fixture hides other teams and no team, keeps Fixture; an unknown team is never hidden by a team: pattern', () => {
  const hidden = (pattern: string, team: { id: string; name: string } | null | undefined): boolean =>
    buildQueue({ now: NOW, me: { jira: ME }, tickets: [ticket({ key: 'OPS-12', ...(team !== undefined ? { team } : {}) })], ignore: { tickets: [pattern] } }).ignoredCount.tickets === 1;
  const fixture = { id: '31415', name: 'Fixture' };
  const falcon = { id: '40200', name: 'Falcon' };
  assert.equal(hidden('team:Fixture', fixture), true);
  assert.equal(hidden('team:31415', fixture), true, 'by id');
  assert.equal(hidden('team:4019', fixture), false, 'an id is matched whole');
  assert.equal(hidden('!team:Fixture', { id: '31415', name: 'Fixture Team' }), false, 'a name matches inside the full team name');
  assert.equal(hidden('team:Fixture', falcon), false);
  assert.equal(hidden('!team:Fixture', falcon), true);
  assert.equal(hidden('!team:Fixture', null), true, 'a ticket with no team');
  assert.equal(hidden('!team:Fixture', fixture), false);
  assert.equal(hidden('!team:Fixture', undefined), false, 'a site with no Team field: never everything hidden');
  assert.equal(hidden('!team:Fixture || type:Epic', undefined), false, 'a team: entry is skipped whole where the team is unknown');
  assert.equal(hidden('summary:thing', undefined), true, 'other entries still apply');
  const approved = buildQueue({ now: NOW, me: { jira: ME }, tickets: [ticket({ key: 'OPS-13', team: falcon, pendingApproval: true })], ignore: { tickets: ['!team:Fixture'] } });
  assert.equal(approved.ignoredCount.tickets, 0, 'a pending approval is never hidden');
});

test('The Settings preview counts the team: hides, and says so when no loaded ticket carries a team (so the pattern hides nothing)', () => {
  const tickets = [ticket({ key: 'OPS-1', team: { id: '1', name: 'Fixture' } }), ticket({ key: 'OPS-2', team: { id: '2', name: 'Falcon' } }), ticket({ key: 'OPS-3', team: null })];
  const p = previewIgnored('tickets', ['!team:Fixture'], { tickets }, ME);
  assert.equal(p.count, 2);
  assert.equal(p.notes, undefined);
  const old = previewIgnored('tickets', ['!team:Fixture'], { tickets: [ticket({ key: 'OPS-1' })] }, ME);
  assert.equal(old.count, 0);
  assert.match(old.notes?.[0] ?? '', /no Team field|refresh the Tickets page/);
  assert.equal(previewIgnored('tickets', ['type:Epic'], { tickets: [ticket({ key: 'OPS-1' })] }, ME).notes, undefined);
});

test('the filter syntax holds: ||, &&, !, phrases, regex, words; one entry is one query and ANY entry hides', () => {
  const run1 = (patterns: string[]): number => buildQueue({ now: NOW, me: { github: ME }, prs: [dependabot(), pr({ number: 1, title: 'Fix the cache key' })], ignore: { prs: patterns } }).ignoredCount.prs;
  assert.equal(run1(['author:dependabot[bot] || author:renovate[bot]']), 1);
  assert.equal(run1(['author:dependabot[bot] && label:dependencies']), 1);
  assert.equal(run1(['author:dependabot[bot] && label:nothing']), 0);
  assert.equal(run1(['!author:dependabot[bot]']), 1, 'a negation hides the other one');
  assert.equal(run1(['"cache key"']), 1);
  assert.equal(run1(['/lodash/']), 1);
  assert.equal(run1(['bump']), 1);
  assert.equal(run1(['bump', 'cache']), 2, 'two entries, one each');
  assert.equal(run1([]), 0);
  assert.equal(run1(['', '   ']), 0, 'blank entries hide nothing');
});

test('a pattern that does not parse hides NOTHING and is reported', () => {
  const q = buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs: [pr()], tickets: [ticket()], ignore: { prs: ['/(/', 'author:ghost'], tickets: ['(project:ABC'] } });
  assert.deepEqual(q.ignoredCount, { prs: 0, tickets: 0 });
  assert.equal(q.ignoreErrors.length, 2);
  assert.deepEqual(q.ignoreErrors.map((e) => `${e.list}:${e.pattern}`), ['prs:/(/', 'tickets:(project:ABC']);
  assert.match(q.ignoreErrors[0]!.error, /Invalid regex/);
});

test('APPROVALS ARE NEVER HIDDEN: a PR with a review draft waiting for your approval, and a ticket with a pending approval, stay even if a pattern matches', () => {
  const q = buildQueue({
    now: NOW,
    me: { github: ME, jira: ME },
    prs: [dependabot({ number: 91, pendingApproval: true }), dependabot({ number: 92 })],
    tickets: [ticket({ key: 'OPS-1', recent: undefined, labels: [], pendingApproval: true }), ticket({ key: 'OPS-2', recent: undefined, labels: [] })],
    ignore: { prs: ['author:dependabot[bot]'], tickets: ['project:OPS'] },
  });
  const flags = Object.fromEntries(q.items.map((i) => [i.key, i.ignored]));
  assert.deepEqual(flags, { '#91': false, '#92': true, 'OPS-1': false, 'OPS-2': true });
});

test('A RUN J.O.B.S STARTED IS NEVER HIDDEN: a PR it started, and any run, stay even when a pattern matches them', () => {
  const q = buildQueue({
    now: NOW,
    me: { github: ME, jira: ME },
    prs: [dependabot({ number: 93, startedByJobs: true })],
    runs: [run({ key: 'OPS-7', title: 'Rotate the certificates' })],
    ignore: { prs: ['author:dependabot[bot]'], tickets: ['project:OPS', 'summary:certificates'] },
  });
  assert.deepEqual(q.items.map((i) => `${i.key}:${i.ignored}`).sort(), ['#93:false', 'OPS-7:false']);
  assert.deepEqual(q.ignoredCount, { prs: 0, tickets: 0 });
});

test('an ignored item can never be in Needs you, whatever its state (a red CI, a review request, a refinement)', () => {
  const q = buildQueue({
    now: NOW,
    me: { github: ME, jira: ME },
    prs: [dependabot({ number: 94, author: ME, ci: 'failing', merge: 'conflicts' }), pr({ number: 2, createdAt: ago(9 * DAY_MS) })],
    tickets: [ticket({ key: 'OPS-3', issuetype: 'Epic' })],
    ignore: { prs: ['branch:dependabot/*', 'author:bob-dev'], tickets: ['type:Epic'] },
  });
  assert.equal(q.needsYou, 0);
  assert.ok(q.items.every((i) => i.ignored));
  assert.equal(q.items.filter((i) => i.group === 'needs-you').length, 3, 'they would have been Needs you');
});

test('"author:me" in a pattern means you', () => {
  const q = buildQueue({ now: NOW, me: { github: ME }, prs: [mine({ number: 5 }), pr({ number: 6 })], ignore: { prs: ['author:me'] } });
  assert.deepEqual(q.items.map((i) => `${i.key}:${i.ignored}`).sort(), ['#5:true', '#6:false']);
});

test('the Settings preview counts exactly what the queue would hide, with the same exemptions, and reports bad patterns', () => {
  const prs = [dependabot(), dependabot({ number: 91, pendingApproval: true }), pr({ number: 1 })];
  const p = previewIgnored('prs', ['author:dependabot[bot]', '/(/'], { prs }, ME);
  assert.equal(p.count, 1);
  assert.equal(p.errors.length, 1);
  const q = buildQueue({ now: NOW, me: { github: ME }, prs, ignore: { prs: ['author:dependabot[bot]'] } });
  assert.equal(q.ignoredCount.prs, previewIgnored('prs', ['author:dependabot[bot]'], { prs }, ME).count);
  assert.equal(previewIgnored('tickets', ['project:OPS'], { tickets: [ticket({ key: 'OPS-1' }), ticket({ key: 'ABC-1' })] }, ME).count, 1);
  assert.equal(previewIgnored('prs', [], { prs }, ME).count, 0);
});

// ---- the Inbox: a state from a tracked snapshot -------------------------------------------------------------------------------------

import type { PrSnap } from '../inbox/feedTypes.js';
import { classifySnap } from './snapState.js';

const snap = (over: Partial<PrSnap> = {}): PrSnap => ({ key: 'h/a/b#7', repo: 'h/a/b', number: 7, title: 'T', url: 'u', author: 'bob-dev', state: 'open', headSha: 's', mine: false, reviewRequested: false, assigned: false, mentionAt: null, comments: [], reviews: [], checks: [], ...over });

test('Inbox snapshots: only what the snapshot proves is named; the rest has no pill', () => {
  assert.equal(classifySnap(snap({ reviewRequested: true }))!.label, 'Needs review');
  assert.equal(classifySnap(snap({ mine: true, author: ME, checks: [{ name: 'lint', conclusion: 'failure' }] }))!.label, 'Pipelines Failed');
  assert.equal(classifySnap(snap({ mine: true, author: ME, checks: [{ name: 'build', conclusion: null }] }))!.label, 'Pipelines Running');
  assert.equal(classifySnap(snap({ mine: true, author: ME, checks: [{ name: 'build', conclusion: 'success' }], reviews: [{ id: 1, user: 'bob', state: 'approved' }] }))!.label, 'Ready to merge');
  assert.equal(classifySnap(snap({ mine: true, author: ME, reviews: [{ id: 2, user: 'bob', state: 'changes_requested' }] }))!.label, 'Changes requested');
  assert.equal(classifySnap(snap({ mentionAt: '2026-10-01T00:00:00Z' })), undefined, 'only mentioned: no state');
  assert.equal(classifySnap(snap({ assigned: true })), undefined);
  assert.equal(classifySnap(snap({ mine: true, author: ME, state: 'merged' })), undefined, 'a closed PR has none');
});

// ---- Stage U1: ad-hoc work, promote + assign, dispatched agents, decisions ---------------------------------------------------------

import { ADHOC_STAGE, DISPATCH_WORD, PIPELINE_STAGES, promoteAndAssign, READY_LABEL, stageOf } from './states.js';

test('U1/M5 ad-hoc work is Running "Ongoing" (it was "Development"), blue, named after its chat; its stage stays Development', () => {
  const r: RunInput = { id: 'adhoc-1', title: 'first prompt', status: 'running', adhoc: true, chat: 'Ad-Hoc #3' };
  const s = classifyRun(r, ctx);
  assert.ok(s);
  assert.equal(label(s), 'running/Ongoing/blue');
  assert.equal(s.id, 'adhoc');
  assert.equal(stageOf(r), ADHOC_STAGE);
  const q = buildQueue({ now: NOW, me: { jira: ME }, runs: [r] });
  assert.equal(q.items[0]!.kind, 'adhoc');
  assert.equal(q.items[0]!.title, 'Ad-Hoc #3', 'the row says the chat name');
  assert.equal(q.items[0]!.chat, 'Ad-Hoc #3');
  assert.equal(q.items[0]!.stage, 'Development');
});

test('U1 ad-hoc work that has a key is an ordinary Ongoing run, at the stage the pipeline parsed', () => {
  const r: RunInput = { id: 'a', key: 'ABC-9', title: 't', status: 'running', adhoc: true, stage: 'Tests' };
  assert.equal(classifyRun(r, ctx)!.id, 'ongoing');
  assert.equal(stageOf(r), 'Tests');
  assert.equal(stageOf({ key: 'ABC-9' }), '', 'no stage parsed yet');
  // The Validation question ends Checks
  assert.deepEqual([...PIPELINE_STAGES], ['Research', 'Planning', 'Development', 'Tests', 'Self-Review', 'Checks', 'Documentation', 'Commit & Push', 'PR']);
});

test('U1 promote + assign keeps chat, log, branch and decisions, gains the key and assignee, becomes Ongoing, and does not change the input', () => {
  const run: RunInput = { id: 'adhoc-1', title: 'x', status: 'running', adhoc: true, chat: 'Ad-Hoc #1', log: 'L', branch: 'feat/x', decisions: ['d1', 'd2'] };
  const before = JSON.stringify(run);
  const p = promoteAndAssign(run, { key: 'ABC-5', assignee: 'alice-dev' });
  assert.equal(JSON.stringify(run), before, 'input untouched');
  assert.equal(p.key, 'ABC-5');
  assert.equal(p.assignee, 'alice-dev');
  assert.equal(p.chat, 'Ad-Hoc #1');
  assert.equal(p.log, 'L');
  assert.equal(p.branch, 'feat/x');
  assert.deepEqual(p.decisions, ['d1', 'd2']);
  assert.notEqual(p.decisions, run.decisions, 'copied');
  assert.equal(p.promotedFrom, 'adhoc-1');
  assert.equal(p.adhoc, undefined);
  assert.equal(classifyRun(p, ctx)!.id, 'ongoing');
  assert.equal(promoteAndAssign(run, { key: 'ABC-5', assignee: 'a', stage: 'Development' }).stage, 'Development');
  assert.equal(promoteAndAssign({ ...run, stage: 'Development' }, { key: 'K-1', assignee: 'a' }).stage, undefined, 'the ad-hoc stage is not carried');
  assert.equal(promoteAndAssign({ ...run, stage: 'Commit & Push' }, { key: 'K-1', assignee: 'a' }).stage, 'Commit & Push');
});

test('U1 a dispatched agent is Running with its one word; finished bumps it to Needs you "<Kind> ready"; the response (or a failure) clears it', () => {
  assert.deepEqual(DISPATCH_WORD, { review: 'Reviewing', refine: 'Refining', check: 'Checking', write: 'Writing', test: 'Testing', address: 'Addressing', fix: 'Fixing', merge: 'Updating', touchup: 'Touching up' });
  assert.deepEqual(READY_LABEL, { review: 'Review ready', refine: 'Refine ready', check: 'Check ready', write: 'Draft ready', test: 'Tests ready', address: 'Plan ready', fix: 'Fix ready', merge: 'Update ready', touchup: 'Touch-up ready' });
  for (const agent of ['review', 'refine', 'check', 'write', 'test', 'address', 'fix', 'merge', 'touchup'] as const) {
    const run: RunInput = { key: 'ABC-1', title: 't', status: 'running', dispatch: { agent } };
    // A review runs in the background as "In review".
    assert.equal(label(classifyRun(run, ctx)!), `running/${agent === 'review' ? 'In review' : DISPATCH_WORD[agent]}/blue`);
    const fin = classifyRun({ ...run, dispatch: { agent, finished: true } }, ctx)!;
    assert.equal(label(fin), `needs-you/${READY_LABEL[agent]}/yellow`);
    assert.equal(fin.id, 'agent-ready');
  }
  const run: RunInput = { key: 'ABC-1', title: 't', status: 'running', dispatch: { agent: 'review' } };
  assert.equal(classifyRun({ ...run, status: 'done' }, ctx)!.id, 'agent-ready', 'status done also means finished');
  assert.equal(classifyRun({ ...run, dispatch: { agent: 'review', finished: true, responded: true } }, ctx), null, 'responded clears it');
  assert.equal(classifyRun({ ...run, status: 'failed' }, ctx), null, 'failed clears it');
  assert.equal(label(classifyRun({ ...run, status: 'waiting', gate: 'stopped', dispatch: { agent: 'review', finished: true, stopped: true } }, ctx)!), 'needs-you/Stopped/yellow', 'an in-depth review that stopped waits for you');
});

test('U1 a dispatched agent on a PR or a ticket REPLACES that row (one row, not two)', () => {
  const p = pr({ number: 7 });
  const t = ticket({ key: 'ABC-1' });
  const runs: RunInput[] = [
    { key: 'ABC-1', title: 'refining', status: 'running', dispatch: { agent: 'refine' } },
    { id: 'r', repo: p.repo, title: 'review', status: 'running', dispatch: { agent: 'review', number: 7 } },
  ];
  const q = buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs: [p], tickets: [t], runs });
  assert.equal(q.items.length, 2);
  assert.equal(q.items.filter((i) => i.key === 'ABC-1').length, 1);
  assert.equal(q.items.find((i) => i.key === 'ABC-1')!.state, 'Refining');
  const prRow = q.items.find((i) => i.key === '#7')!;
  assert.equal(prRow.kind, 'agent');
  assert.equal(prRow.state, 'In review');
  assert.deepEqual(prRow.ref, { repo: p.repo, number: 7 });
  const q2 = buildQueue({ now: NOW, me: { github: ME }, prs: [p, pr({ number: 8 })], runs: [runs[1]!] });
  assert.deepEqual(q2.items.map((i) => i.key).sort(), ['#7', '#8']);
  assert.equal(q2.items.find((i) => i.key === '#8')!.kind, 'pr');
});

test('U1 a Jira lifecycle order is a Needs you row named after its move, and it holds its ticket (no second row)', () => {
  const text = 'Pull request #7 is open for ABC-2, but Jira still says In Progress. Move ABC-2 to In Review.';
  const q = buildQueue({
    now: NOW,
    me: { jira: ME },
    tickets: [ticket({ key: 'ABC-2' }), ticket({ key: 'ABC-3' })],
    decisions: [{ id: 'dec-1', key: 'ABC-2', pr: 'ghe.example.test/acme/widget-api#7', text, kind: 'offer-review', at: NOW - 2 * 3_600_000 }],
  });
  const d = q.items.find((i) => i.kind === 'decision')!;
  assert.equal(d.group, 'needs-you');
  assert.equal(d.state, 'Move to In Review');
  assert.equal(d.stateId, 'needs-decision');
  assert.equal(d.title, text);
  assert.equal(d.meta, 'ABC · acme/widget-api#7 · 2 h');
  assert.deepEqual(d.ref, { key: 'ABC-2' });
  assert.equal(q.items.filter((i) => i.key === 'ABC-2').length, 1, 'the ticket row is replaced');
  assert.equal(q.items.filter((i) => i.key === 'ABC-3').length, 1);
  const done = buildQueue({ now: NOW, me: { jira: ME }, decisions: [{ id: 'd2', key: 'ABC-4', text: 'x', kind: 'decide-done' }] });
  assert.match(done.items[0]!.reason, /merged/);
  assert.equal(done.items[0]!.state, 'Move to Done');
  const start = buildQueue({ now: NOW, me: { jira: ME }, tickets: [ticket({ key: 'ABC-5' })], decisions: [{ id: 'order-start:ABC-5', key: 'ABC-5', pr: '', text: 'y', kind: 'order-start' }] });
  assert.deepEqual(start.items.map((i) => [i.key, i.state]), [['ABC-5', 'Move to In Progress']], 'the order holds its ticket');
  for (const label of Object.values(ORDER_LABELS)) assert.doesNotMatch(label, /\?/);
});

test('U1 approvals badge, chat and stage travel on the row', () => {
  const q = buildQueue({ now: NOW, me: { jira: ME }, runs: [{ key: 'ABC-1', title: 't', status: 'running', approvals: 2, chat: 'Dev - ABC-1', stage: 'Write' }] });
  assert.equal(q.items[0]!.approvals, 2);
  assert.equal(q.items[0]!.chat, 'Dev - ABC-1');
  assert.equal(q.items[0]!.stage, 'Write');
});


test('F3 Ready to merge, every combination on YOUR PR: approval + no open threads + CI passing/none is ready; open threads make it "Comments to address" with the count; CI and changes keep their own states', () => {
  const rows: [string, Partial<PrInput>, string][] = [
    ['approved, 0 threads, CI passing', { review: 'approved', ci: 'passing', unresolvedThreads: 0 }, 'watching/Ready to merge/green'],
    ['approved, 0 threads, no CI', { review: 'approved', ci: 'none', unresolvedThreads: 0 }, 'watching/Ready to merge/green'],
    ['approved, threads not known (REST listing)', { review: 'approved', ci: 'passing' }, 'watching/Ready to merge/green'],
    ['approved, 1 open thread', { review: 'approved', ci: 'passing', unresolvedThreads: 1 }, 'needs-you/Comments to address/yellow'],
    ['approved, 4 open threads, no CI', { review: 'approved', ci: 'none', unresolvedThreads: 4 }, 'needs-you/Comments to address/yellow'],
    ['approved, open threads, CI still running', { review: 'approved', ci: 'pending', unresolvedThreads: 2 }, 'watching/Pipelines Running/blue'],
    ['approved, open threads, CI failed', { review: 'approved', ci: 'failing', unresolvedThreads: 2 }, 'needs-you/Pipelines Failed/red'],
    ['approved, 0 threads, CI failed', { review: 'approved', ci: 'failing', unresolvedThreads: 0 }, 'needs-you/Pipelines Failed/red'],
    ['changes requested, 0 threads', { review: 'changes_requested', ci: 'passing', unresolvedThreads: 0 }, 'needs-you/Changes requested/yellow'],
    ['not approved, 0 threads', { review: 'pending', ci: 'passing', unresolvedThreads: 0 }, 'watching/Waiting on reviews/green'],
    ['not approved, open threads', { review: 'pending', ci: 'passing', unresolvedThreads: 3 }, 'watching/Waiting on reviews/green'],
    ['no review at all, 0 threads', { review: 'none', ci: 'none', unresolvedThreads: 0 }, 'watching/Waiting on reviews/green'],
  ];
  for (const [name, over, want] of rows) assert.equal(label(classifyPr(mine(over), ctx)), want, name);
  const s = classifyPr(mine({ review: 'approved', ci: 'passing', unresolvedThreads: 2 }), ctx);
  assert.equal(s.id, 'comments-to-address');
  assert.equal(s.personRole, 'author');
  assert.match(s.reason, /approved, but 2 review threads are still unresolved/);
  assert.match(classifyPr(mine({ review: 'approved', ci: 'passing', unresolvedThreads: 1 }), ctx).reason, /1 review thread is still unresolved/);
});

test('F3 on SOMEONE ELSE\'S PR: it is ready to merge for you only without open threads; with them it stays "Reviewed"', () => {
  const base = { myActivityAt: ago(DAY_MS), lastCommitAt: ago(2 * DAY_MS), review: 'approved' as const, ci: 'passing' as const };
  assert.equal(label(classifyPr(pr({ ...base, unresolvedThreads: 0 }), ctx)), 'watching/Ready to merge/green');
  assert.equal(label(classifyPr(pr({ ...base, unresolvedThreads: 2 }), ctx)), 'watching/Reviewed/green');
});


import { STAGE_PILL, stagePill } from './states.js';

test('M5/Stage M stage -> pill: the nine milestones; old stage names still render; an unknown or missing stage shows "Starting"', () => {
  const table: [string, string][] = [
    ['Research', 'Researching'],
    ['Planning', 'Planning'],
    ['Development', 'Developing'],
    // An older record at Validation is at the end of Checks
    ['Validation', 'Checking'],
    ['Tests', 'Testing'],
    ['Checks', 'Checking'],
    ['Documentation', 'Documenting'],
    ['Commit & Push', 'Committing'],
    ['PR', 'Opening PR'],
    ['Checkout & Pull', 'Checking out'],
    // records written before Stage M
    ['Setup', 'Researching'],
    ['Write', 'Developing'],
    ['Commit', 'Committing'],
    ['Hooks', 'Committing'],
    ['Checker', 'Checking'],
    ['Docs', 'Documenting'],
    ['Push', 'Committing'],
  ];
  for (const [stage, pill] of table) {
    const s = classifyRun({ key: 'ABC-1', title: 't', status: 'running', stage }, ctx)!;
    assert.equal(s.label, pill, stage);
    assert.equal(s.group, 'running');
    assert.equal(s.tone, 'blue');
    assert.equal(s.id, 'ongoing');
  }
  assert.deepEqual(Object.keys(STAGE_PILL), [...PIPELINE_STAGES, 'Checkout & Pull'], 'every stage of the bar has a pill (and a takeover run\'s first)');
  for (const [stage, pill] of [['fetch', 'Researching'], ['worktree', 'Researching'], ['install', 'Researching'], ['refine', 'Planning'], ['Plan', 'Planning'], ['fix round', 'Checking']] as const) assert.equal(stagePill(stage), pill, stage);
  for (const stage of [undefined, '', 'Frobnicate']) {
    assert.equal(classifyRun({ key: 'ABC-1', title: 't', status: 'running', ...(stage !== undefined ? { stage } : {}) }, ctx)!.label, 'Starting', `${stage}`);
  }
});

test('A pending pipeline question (gate = its step id) is "Needs input", not "Needs <step>"; a free-form gate keeps its own label', () => {
  for (const gate of ['planning', 'validation', 'docs', 'commit-push', 'git-commit', 'push', 'pr', 'repo', 'tests', 'dispute']) {
    const s = classifyRun({ key: 'ABC-1', title: 't', status: 'waiting', gate }, ctx)!;
    assert.equal(s.label, 'Needs input', gate);
    assert.equal(s.group, 'needs-you');
  }
  assert.equal(classifyRun({ key: 'ABC-1', title: 't', status: 'waiting', gate: 'review' }, ctx)!.label, 'Needs review');
});

test('M5 a pending gate beats the stage: the row is Needs you whatever the stage', () => {
  for (const stage of ['Setup', 'Research', 'Write', 'Tests', 'Docs', 'Push', 'PR']) {
    const s = classifyRun({ key: 'ABC-1', title: 't', status: 'waiting', gate: 'decision', stage }, ctx)!;
    assert.equal(s.group, 'needs-you', stage);
    assert.equal(s.label, 'Needs input');
    const viaGate = classifyRun({ key: 'ABC-1', title: 't', status: 'running', gate: 'decision', stage }, ctx)!;
    assert.equal(viaGate.group, 'needs-you');
  }
});

test('M5 ad-hoc rows: Running "Ongoing"; Needs you when a decision is pending; finished ones are history, so never Watching or Backlog', () => {
  const adhoc: RunInput = { id: 'a1', title: 'first prompt', status: 'running', adhoc: true, chat: 'Ad-Hoc #1' };
  assert.equal(label(classifyRun(adhoc, ctx)!), 'running/Ongoing/blue');
  assert.equal(classifyRun({ ...adhoc, stage: 'Tests' }, ctx)!.label, 'Ongoing', 'a stage never relabels ad-hoc work');
  const waiting = classifyRun({ ...adhoc, status: 'waiting', gate: 'decision' }, ctx)!;
  assert.equal(waiting.group, 'needs-you');
  assert.equal(classifyRun({ ...adhoc, status: 'done' }, ctx), null);
  assert.equal(classifyRun({ ...adhoc, status: 'failed' }, ctx), null);
  for (const status of ['running', 'waiting'] as const) {
    const q = buildQueue({ now: NOW, me: { jira: ME }, runs: [{ ...adhoc, status, ...(status === 'waiting' ? { gate: 'decision' } : {}) }] });
    assert.ok(q.items.every((i) => i.group !== 'watching' && i.group !== 'backlog'), status);
  }
});

test('M5 a promoted item is a ticket: it follows the stage pills', () => {
  const run = promoteAndAssign({ id: 'a1', title: 'x', status: 'running', adhoc: true, stage: 'Development' }, { key: 'ABC-5', assignee: 'me', stage: 'Tests' });
  assert.equal(classifyRun(run, ctx)!.label, 'Testing');
});

test('M5 the row carries the pill as its state text', () => {
  const q = buildQueue({ now: NOW, me: { jira: ME }, runs: [{ key: 'ABC-1', title: 't', status: 'running', stage: 'Docs' }] });
  assert.equal(q.items[0]!.state, 'Documenting');
  assert.equal(q.items[0]!.stateId, 'ongoing');
});


import { priorityRank, priorityTone } from './states.js';

const tk = (key: string, extra: Partial<TicketInput> = {}): TicketInput => ({ key, summary: key, status: 'To Do', assignee: null, ...extra });

test('M6 priority tone by POSITION: a 5-level scheme (Highest, High, Medium, Low, Lowest)', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map((p) => priorityTone('x', p, 5)), ['red', 'yellow', 'green', 'grey', 'grey']);
});

test('M6 priority tone by POSITION: a custom 3-level scheme (the names do not matter)', () => {
  assert.deepEqual([0, 1, 2].map((p) => priorityTone('Wibble', p, 3)), ['red', 'green', 'grey']);
});

test('M6 priority tone by POSITION: a custom 6-level scheme and a 2-level and a 1-level one', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((p) => priorityTone('x', p, 6)), ['red', 'yellow', 'green', 'green', 'grey', 'grey']);
  assert.deepEqual([0, 1].map((p) => priorityTone('x', p, 2)), ['red', 'grey']);
  assert.equal(priorityTone('x', 0, 1), 'green');
  assert.deepEqual([0, 1, 2, 3].map((p) => priorityTone('x', p, 4)), ['red', 'yellow', 'green', 'grey'], 'Critical, High, Medium, Low');
});

test('M6 position beats the name: a scheme where "Lowest" is listed first is red', () => {
  assert.equal(priorityTone('Lowest', 0, 5), 'red');
  assert.equal(priorityTone('Highest', 4, 5), 'grey');
});

test('M6 name fallback when the list could not be read: Highest/Blocker/Critical red, High amber, Medium/Major green, Low/Lowest/Minor/Trivial grey, unknown grey', () => {
  const want: [string, string][] = [['Highest', 'red'], ['Blocker', 'red'], ['High', 'yellow'], ['Critical', 'red'], ['Medium', 'green'], ['Major', 'green'], ['Low', 'grey'], ['Lowest', 'grey'], ['Minor', 'grey'], ['Trivial', 'grey'], ['highest', 'red'], ['Whatever', 'grey']];
  for (const [name, tone] of want) assert.equal(priorityTone(name), tone, name);
  assert.equal(priorityTone('High', 9, 5), 'yellow', 'a position outside the list is ignored: the name decides');
});

test('M6 a Backlog ticket row shows Jira\'s own priority name in the pill, in the tone of its position; the state stays "backlog"', () => {
  const s = classifyTicket(tk('ABC-1', { priority: 'Blocker', priorityPos: 0, priorityCount: 3 }), ctx);
  assert.equal(s.label, 'Blocker', 'Jira\'s own name, not a translation');
  assert.equal(s.tone, 'red');
  assert.equal(s.group, 'backlog');
  assert.equal(s.id, 'backlog');
  const q = buildQueue({ now: NOW, me: { jira: ME }, tickets: [tk('ABC-2', { priority: 'Lowest', priorityPos: 4, priorityCount: 5 })] });
  assert.equal(q.items[0]!.state, 'Lowest');
  assert.equal(q.items[0]!.tone, 'grey');
  assert.equal(q.items[0]!.token, '--queue-grey');
  assert.equal(q.items[0]!.priority, 'Lowest');
});

test('M6 no priority: no pill change (the row keeps its usual label); a Done ticket is not relabelled', () => {
  assert.equal(classifyTicket(tk('ABC-1'), ctx).label, 'Backlog');
  assert.equal(classifyTicket(tk('ABC-1', { priority: '  ' }), ctx).label, 'Backlog');
  assert.equal(classifyTicket(tk('ABC-1', { status: 'Done', priority: 'High' }), ctx).label, 'Backlog');
});

test('M6 priority only relabels the Backlog: your ticket in progress stays Ongoing, a new one stays Needs refinement', () => {
  assert.equal(classifyTicket(tk('ABC-1', { status: 'In Progress', assignee: ME, priority: 'High' }), ctx).label, 'Pending Start');
  assert.equal(classifyTicket(tk('ABC-2', { priority: 'High', recent: 'added', labels: ['refine-by-devs'], reporter: 'rita', created: new Date(NOW - DAY_MS).toISOString() }), ctx).label, 'Needs refinement');
});

test('M6 Backlog rows sort by priority, highest first, then by the board\'s own order', () => {
  const tickets = [
    tk('ABC-1', { priority: 'Low', priorityPos: 3, priorityCount: 5 }),
    tk('ABC-2', { priority: 'Highest', priorityPos: 0, priorityCount: 5 }),
    tk('ABC-3'),
    tk('ABC-4', { priority: 'Medium', priorityPos: 2, priorityCount: 5 }),
    tk('ABC-5', { priority: 'Highest', priorityPos: 0, priorityCount: 5 }),
    tk('ABC-6', { priority: 'High', priorityPos: 1, priorityCount: 5 }),
    tk('ABC-7', { priority: 'Lowest', priorityPos: 4, priorityCount: 5 }),
  ];
  const q = buildQueue({ now: NOW, me: { jira: ME }, tickets });
  assert.deepEqual(q.items.map((i) => i.key), ['ABC-2', 'ABC-5', 'ABC-6', 'ABC-4', 'ABC-1', 'ABC-7', 'ABC-3'], 'Highest (board order), High, Medium, Low, Lowest, then no priority last');
});

test('M6 the sort falls back to the name when no list is known, and mixes list and name by rank', () => {
  const q = buildQueue({ now: NOW, me: { jira: ME }, tickets: [tk('ABC-1', { priority: 'Trivial' }), tk('ABC-2', { priority: 'Blocker' }), tk('ABC-3', { priority: 'Major' })] });
  assert.deepEqual(q.items.map((i) => i.key), ['ABC-2', 'ABC-3', 'ABC-1']);
  assert.ok(priorityRank('Blocker') < priorityRank('Major') && priorityRank('Major') < priorityRank('Trivial') && priorityRank('Trivial') < priorityRank(undefined));
});

test('M6 other groups keep their order (red first, then oldest first); the priority sort touches only the Backlog', () => {
  const q = buildQueue({
    now: NOW,
    me: { jira: ME },
    tickets: [tk('ABC-9', { priority: 'Lowest', priorityPos: 4, priorityCount: 5 }), tk('ABC-8', { priority: 'Highest', priorityPos: 0, priorityCount: 5 })],
    runs: [{ key: 'ABC-1', title: 't', status: 'running', stage: 'Tests' }],
  });
  assert.deepEqual(q.items.map((i) => i.key), ['ABC-1', 'ABC-8', 'ABC-9']);
  assert.equal(q.items[0]!.group, 'running');
});


import { mergeability, ORDER_LABELS } from './states.js';

test('C2 mergeability, named combinations on YOUR PR: the label, the tone and the reason', () => {
  const good = { review: 'approved', ci: 'passing', unresolvedThreads: 0, mergeStatus: 'clean', mergeable: true, merge: 'clean' } as const;
  const rows: [string, Partial<PrInput>, string, RegExp][] = [
    ['everything holds', {}, 'watching/Ready to merge/green', /Mergeable: no unresolved comments, CI passing, approved, branch up to date, no conflicts/],
    ['no CI at all', { ci: 'none' }, 'watching/Ready to merge/green', /no CI checks/],
    ['HAS_HOOKS with CI passing', { mergeStatus: 'has_hooks' }, 'watching/Ready to merge/green', /Mergeable/],
    ['UNSTABLE with CI passing', { mergeStatus: 'unstable' }, 'watching/Ready to merge/green', /Mergeable/],
    ['UNSTABLE with no CI is not clean enough', { mergeStatus: 'unstable', ci: 'none' }, 'watching/Waiting on reviews/green', /Branch checks are not passing/],
    ['HAS_HOOKS with no CI is not clean enough', { mergeStatus: 'has_hooks', ci: 'none' }, 'watching/Waiting on reviews/green', /Branch checks are not passing/],
    ['BEHIND', { mergeStatus: 'behind', merge: 'behind' }, 'needs-you/Behind main/yellow', /^Branch is behind main$/],
    ['DIRTY', { mergeStatus: 'dirty', merge: 'conflicts', mergeable: false }, 'needs-you/Blocked/red', /^Has conflicts$/],
    ['CONFLICTING only (status says clean)', { mergeable: false, merge: 'conflicts' }, 'needs-you/Blocked/red', /^Has conflicts$/],
    ['BLOCKED by branch rules', { mergeStatus: 'blocked', merge: 'blocked' }, 'watching/Waiting on reviews/green', /Blocked by the branch rules/],
    ['mergeable still UNKNOWN', { mergeable: null, merge: 'unknown', mergeStatus: 'unknown' }, 'watching/Waiting on reviews/green', /GitHub has not said yet/],
    ['one unresolved thread', { unresolvedThreads: 1 }, 'needs-you/Comments to address/yellow', /still unresolved/],
  ];
  for (const [name, over, want, why] of rows) {
    const st = classifyPr(mine({ ...good, ...over }), ctx);
    assert.equal(label(st), want, name);
    assert.match(st.reason, why, name);
  }
  // Not approved / changes requested / CI failing / CI running keep their own earlier states and are never Mergeable.
  assert.equal(label(classifyPr(mine({ ...good, review: 'pending' }), ctx)), 'watching/Waiting on reviews/green');
  assert.equal(label(classifyPr(mine({ ...good, review: 'changes_requested' }), ctx)).startsWith('needs-you/Changes requested'), true);
  assert.equal(label(classifyPr(mine({ ...good, ci: 'failing' }), ctx)), 'needs-you/Pipelines Failed/red');
  assert.equal(label(classifyPr(mine({ ...good, ci: 'pending' }), ctx)), 'watching/Pipelines Running/blue');
});

test('C2 mergeability: a PR you reviewed is Ready to merge on the same rule, and says why when it is not', () => {
  const base = { myActivityAt: ago(2 * DAY_MS), lastCommitAt: ago(3 * DAY_MS), review: 'approved', ci: 'passing', unresolvedThreads: 0, mergeStatus: 'clean', mergeable: true, merge: 'clean' } as const;
  assert.equal(label(classifyPr(pr({ ...base }), ctx)), 'watching/Ready to merge/green');
  assert.equal(label(classifyPr(pr({ ...base, mergeStatus: 'behind', merge: 'behind' }), ctx)), 'watching/Reviewed/green');
  assert.equal(classifyPr(pr({ ...base, mergeStatus: 'behind', merge: 'behind' }), ctx).reason, 'Branch is behind main');
  assert.equal(classifyPr(pr({ ...base, mergeStatus: 'dirty', merge: 'conflicts', mergeable: false }), ctx).reason, 'Has conflicts');
  assert.equal(label(classifyPr(pr({ ...base, mergeable: null }), ctx)), 'watching/Reviewed/green');
  assert.equal(label(classifyPr(pr({ ...base, review: 'changes_requested' }), ctx)), 'watching/Reviewed/green');
});

test('C2 mergeability: the full combination table agrees with an independent reading of the rule (all 2016 combinations)', () => {
  const threads = [0, 2];
  const cis = ['passing', 'none', 'failing', 'pending'] as const;
  const reviews = ['approved', 'changes_requested', 'pending', 'none'] as const;
  const statuses = ['clean', 'has_hooks', 'unstable', 'behind', 'dirty', 'blocked', 'unknown'] as const;
  const mergeables = [true, false, null] as const;
  let n = 0;
  let mergeable = 0;
  for (const t of threads) for (const ci of cis) for (const review of reviews) for (const st of statuses) for (const m of mergeables) for (const draft of [false, true]) {
    n++;
    const want = t === 0 && (ci === 'passing' || ci === 'none') && review === 'approved' && (st === 'clean' || ((st === 'has_hooks' || st === 'unstable') && ci === 'passing')) && m === true && !draft;
    const got = mergeability({ ci, review, merge: 'clean', draft, unresolvedThreads: t, mergeStatus: st, mergeable: m });
    assert.equal(got.ok, want, JSON.stringify({ t, ci, review, st, m, draft }));
    assert.equal(got.checks.every((c) => c.ok), got.ok);
    assert.equal(got.checks.length, 5);
    if (want) mergeable++;
  }
  assert.equal(n, 2 * 4 * 4 * 7 * 3 * 2);
  assert.equal(mergeable, 4, 'CI passing with clean, has_hooks or unstable; no CI with clean only');
});

test('C2 mergeability: an unresolved count that is not known never blocks, a source that cannot tell never blocks, a live UNKNOWN does', () => {
  const ok = { ci: 'passing', review: 'approved', draft: false } as const;
  assert.equal(mergeability({ ...ok, merge: 'clean' }).ok, true, 'REST listing: no thread count, coarse clean');
  assert.equal(mergeability({ ...ok, merge: 'unknown' }).ok, true, 'an Inbox snapshot proves nothing about the branch: it does not block the label');
  assert.equal(mergeability({ ...ok, merge: 'unknown', mergeStatus: 'unknown', mergeable: null }).ok, false, 'GitHub itself said unknown');
});


test('one record per ticket: my open PR that names the ticket hides the ticket row and a stopped or working run of it; the PR row stands', () => {
  const q = buildQueue({
    now: NOW,
    me: { github: ME, jira: ME },
    prs: [mine({ number: 196, title: '[ABC-9] - Decouple the cache', headRef: 'feature/ABC-9-decouple-the-cache', review: 'pending' })],
    tickets: [ticket({ key: 'ABC-9', status: 'In Progress', assignee: ME, chat: true }), ticket({ key: 'ABC-10', status: 'In Progress', assignee: ME })],
    runs: [{ key: 'ABC-9', title: 'Decouple', status: 'running', stage: 'Development' }],
  });
  const ids = q.items.map((i) => `${i.kind}:${i.id}`);
  assert.deepEqual(ids.filter((i) => i.includes('ABC-9') || i.includes('#196')), ['pr:ghe.example.test/acme/widget-api#196']);
  assert.ok(ids.includes('ticket:ABC-10'), 'a ticket no PR names keeps its row');
});

// Refined the same day (fix 61): a ticket and its PR are one and the same whoever opened it; only a RUN yields to my PR alone.
test('one record per ticket: a run waiting on the person keeps its Needs-you row; a PR by someone else stands for its ticket', () => {
  const q = buildQueue({
    now: NOW,
    me: { github: ME, jira: ME },
    prs: [mine({ number: 196, title: '[ABC-9] - x', headRef: 'feature/ABC-9-x' }), pr({ number: 5, title: '[ABC-11] - theirs', headRef: 'feature/ABC-11-theirs' })],
    tickets: [ticket({ key: 'ABC-11', status: 'In Progress', assignee: ME })],
    runs: [{ key: 'ABC-9', title: 'x', status: 'waiting', gate: 'validation' }],
  });
  assert.ok(q.items.some((i) => i.kind === 'run' && i.id === 'ABC-9' && i.group === 'needs-you'));
  assert.ok(!q.items.some((i) => i.kind === 'ticket' && i.id === 'ABC-11'), 'their PR stands for the ticket');
  assert.ok(q.items.some((i) => i.kind === 'pr' && i.title.includes('ABC-11')));
});

test('prTicketKey: the title first, then the branch; the placeholder is not a key', () => {
  assert.equal(prTicketKey('[ABC-12] - Add a thing', 'feature/ABC-99-other'), 'ABC-12');
  assert.equal(prTicketKey('Add a thing', 'feature/abc-12-add'), 'ABC-12');
  assert.equal(prTicketKey('[TASK-0000] wip', 'jobs/task-0000-wip'), undefined);
  assert.equal(prTicketKey('Bump deps', undefined), undefined);
});


const br = (repo: string, ahead: number, author?: string, at?: string) => ({ repo, branch: `feature/ABC-7-x`, ahead, ...(author ? { author } : {}), ...(at ? { at } : {}) });

test('a branch with changes that names the ticket: picked up by its assignee, In Progress by Other in Watching even when Jira says To Do', () => {
  const s = classifyTicket(ticket({ key: 'ABC-7', status: 'To Do', assignee: 'carol', branches: [br('ghe.example.test/acme/api', 3, 'carol-gh')] }), ctx);
  assert.equal(label(s), 'watching/In Progress by Other/blue');
  assert.equal(s.person, 'carol');
  assert.match(s.reason, /picked up by carol: branch with changes: acme\/api:feature\/ABC-7-x \(\+3\) \(Jira still says To Do\)/);
});

test('nobody assigned: the latest author of the branch commits owns it; several repositories are one row with their count', () => {
  const t = ticket({ key: 'ABC-7', status: 'To Do', assignee: null, branches: [br('ghe.example.test/acme/api', 2, 'dave', ago(DAY_MS)), br('ghe.example.test/acme/web', 1, 'erin', ago(3_600_000))] });
  const s = classifyTicket(t, ctx);
  assert.equal(s.person, 'erin');
  assert.equal(s.id, 'in-progress-other');
  const q = buildQueue({ now: NOW, me: { github: ME, jira: ME }, tickets: [t] });
  // fix 68 (updated on purpose): the ticket row and one row per branch; the cockpit collapses them into one item.
  assert.deepEqual(q.items.map((i) => i.kind).sort(), ['branch', 'branch', 'ticket']);
  assert.match(q.items.find((i) => i.kind === 'ticket')!.meta, /2 repos/);
});

test('a branch with changes by ME on an unassigned ticket, or on my ticket, is mine: Running, In Progress', () => {
  const byMe = classifyTicket(ticket({ key: 'ABC-7', status: 'To Do', assignee: null, branches: [br('ghe.example.test/acme/api', 1, 'alice-gh')] }), { ...ctx, meGh: 'alice-gh' });
  assert.equal(label(byMe), 'running/In Progress/blue');
  // Refined the same day (fix 67): assigned to me but every commit is someone else's is THEIR work in progress; with no author known it is mine.
  const assigned = classifyTicket(ticket({ key: 'ABC-7', status: 'To Do', assignee: ME, branches: [br('ghe.example.test/acme/api', 4, 'someone')] }), ctx);
  assert.equal(label(assigned), 'watching/In Progress by Other/blue');
  assert.equal(assigned.person, 'someone');
  const unknownAuthor = classifyTicket(ticket({ key: 'ABC-7', status: 'To Do', assignee: ME, branches: [br('ghe.example.test/acme/api', 4)] }), ctx);
  assert.equal(unknownAuthor.group, 'running');
});

test('Jira-to-GitHub matching: a branch whose latest commit is the person\'s by login, git name or e-mail is mine, not someone\'s to join', () => {
  const self = { github: 'qa1bcd', jira: 'Ada Lovelace', aliases: ['alovelace', 'Ada Lovelace', ['ada', 'example.test'].join('@')] };
  const ticketWith = (b: ReturnType<typeof br> & { authorEmail?: string }) => ticket({ key: 'ABC-7', status: 'In Progress', assignee: 'Ada Lovelace', branches: [b] });
  for (const b of [br('ghe.example.test/acme/api', 2, 'qa1bcd'), br('ghe.example.test/acme/api', 2, 'Ada Lovelace'), { ...br('ghe.example.test/acme/api', 2, 'A. L.'), authorEmail: ['ada', 'example.test'].join('@') }]) {
    const q = buildQueue({ now: NOW, me: self, tickets: [ticketWith(b)] });
    const row = q.items.find((i) => i.kind === 'branch')!;
    assert.equal(row.mine, true, `${b.author}`);
    assert.equal(row.joined, undefined);
    assert.equal(q.items.find((i) => i.kind === 'ticket')!.state, 'In Progress', `${b.author}: the ticket is mine, not In Progress by Other`);
  }
  // The Jira display name (what the board calls the person) alone already matches a commit's git author name.
  const loginOnly = buildQueue({ now: NOW, me: { github: 'qa1bcd', jira: 'Ada Lovelace' }, tickets: [ticketWith(br('ghe.example.test/acme/api', 2, 'Ada Lovelace'))] });
  assert.equal(loginOnly.items.find((i) => i.kind === 'branch')!.mine, true, 'the Jira name alone already matches the git name');
  const other = buildQueue({ now: NOW, me: self, tickets: [ticketWith(br('ghe.example.test/acme/api', 2, 'carol'))] });
  assert.equal(other.items.find((i) => i.kind === 'branch')!.mine, undefined);
  assert.equal(other.items.find((i) => i.kind === 'ticket')!.state, 'In Progress by Other');
  // My own branch is never "Joined", even on a ticket I joined.
  const joined = buildQueue({ now: NOW, me: self, tickets: [{ ...ticketWith(br('ghe.example.test/acme/api', 2, 'qa1bcd')), joined: true }] });
  const jr = joined.items.find((i) => i.kind === 'branch')!;
  assert.deepEqual([jr.mine, jr.joined, jr.state === 'Joined'], [true, undefined, false]);
});

test('a branch with no commits beyond the default branch changes nothing; a done ticket stays done', () => {
  assert.equal(classifyTicket(ticket({ key: 'ABC-7', status: 'To Do', recent: 'updated', labels: [], branches: [br('ghe.example.test/acme/api', 0, 'carol')] }), ctx).group, 'backlog');
  assert.equal(classifyTicket(ticket({ key: 'ABC-7', status: 'Done', branches: [br('ghe.example.test/acme/api', 3, 'carol')] }), ctx).reason, 'done');
});

test('A ticket off the board\'s planning view (an Epic, a Saga, a story of another board) is not in the Backlog, Needs refinement or Watching; mine, or with a branch, still shows', () => {
  const q = buildQueue({
    now: NOW,
    me: { github: ME, jira: ME },
    tickets: [
      ticket({ key: 'ABC-1', recent: 'updated', labels: [] }),
      ticket({ key: 'ABC-2', recent: 'updated', labels: [], offBacklog: true }),
      ticket({ key: 'ABC-3', recent: 'added', offBacklog: true }),
      ticket({ key: 'ABC-4', status: 'In Progress', assignee: 'boss', offBacklog: true }),
      ticket({ key: 'ABC-5', status: 'In Progress', assignee: ME, offBacklog: true }),
      ticket({ key: 'ABC-6', status: 'In Progress', assignee: 'carol', offBacklog: true, branches: [br('ghe.example.test/acme/api', 2, 'carol')] }),
      ticket({ key: 'ABC-8', recent: 'added' }),
    ],
  });
  const shown = q.items.filter((i) => i.kind === 'ticket').map((i) => [i.key, i.stateId]);
  assert.deepEqual(shown.sort(), [['ABC-1', 'backlog'], ['ABC-5', 'ongoing'], ['ABC-6', 'in-progress-other'], ['ABC-8', 'needs-refinement']]);
});

test('"Move to In Review" for my ready, green PR makes that PR\'s row "Ready to Review" in Needs you (green), not a second row; without it the PR is back in its place', () => {
  const myPr = mine({ number: 196, title: '[ABC-9] - Decouple', headRef: 'feature/ABC-9-decouple', review: 'pending' });
  const offer = { id: 'offer-review:ABC-9:acme/widget-api#196', key: 'ABC-9', pr: 'acme/widget-api#196', text: 'Pull request #196 is open for ABC-9, but Jira still says In Progress. Move ABC-9 to In Review.', kind: 'offer-review' as const };
  const q = buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs: [myPr], decisions: [offer] });
  assert.equal(q.items.length, 1);
  const row = q.items[0]!;
  assert.deepEqual([row.kind, row.group, row.state, row.lifecycleId, row.ref.key], ['pr', 'needs-you', 'Ready to Review', offer.id, 'ABC-9']);
  const after = buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs: [myPr] }).items[0]!;
  assert.notEqual(after.group, 'needs-you');
  assert.equal(after.lifecycleId, undefined);
  // a Done question (merged PR, no row of its own any more) is still its own Needs-you row
  const done = buildQueue({ now: NOW, me: { github: ME, jira: ME }, decisions: [{ ...offer, id: 'decide-done:ABC-9:x', kind: 'decide-done' as const, text: 'Merged. Mark ABC-9 Done?' }] });
  assert.equal(done.items[0]!.kind, 'decision');
});

test('A ticket\'s review agent does not hide the ticket: its branches without a PR join the group; a pipeline run still stands for it', () => {
  const t = ticket({ key: 'ABC-7', status: 'In Review', assignee: ME, recent: 'updated', labels: [], branches: [br('ghe.example.test/acme/web', 1, 'carol')] });
  const prs = [pr({ number: 1, title: '[ABC-7] - api part', headRef: 'feature/ABC-7-api', author: 'carol' })];
  const withReview = buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs, tickets: [t], runs: [{ key: 'ABC-7', title: 'ABC-7: 1 pull request', status: 'running', dispatch: { agent: 'review' } }] });
  const row = withReview.items.find((i) => i.kind === 'ticket' && i.id === 'ABC-7');
  assert.ok(row, 'the ticket row stays beside its review');
  assert.equal(row!.state, 'In Progress by Other');
  const withRun = buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs, tickets: [t], runs: [{ key: 'ABC-7', title: 'x', status: 'running', stage: 'Development' }] });
  assert.ok(!withRun.items.some((i) => i.kind === 'ticket'), 'a pipeline run stands for the ticket');
});


import { readyForReview, unansweredFeedback, wizBlocking } from './states.js';

test('A Wiz finding is a failing Wiz check or a change request standing from the Wiz app; it is Needs you, red, before a plain failure', () => {
  assert.equal(wizBlocking({ failingChecks: ['Wiz Scan'] }), true);
  assert.equal(wizBlocking({ failingChecks: ['wiz-cli'] }), true);
  assert.equal(wizBlocking({ blockedBy: ['wiz-app[bot]'] }), true);
  assert.equal(wizBlocking({ failingChecks: ['lint', 'Wizard tests'] }), false, 'a word that only starts with wiz is not Wiz');
  assert.equal(wizBlocking({ blockedBy: ['carol'] }), false);
  const s = classifyPr(mine({ ci: 'failing', failingChecks: ['lint', 'Wiz Scan'] }), ctx);
  assert.deepEqual([s.group, s.label, s.tone], ['needs-you', 'Wiz findings', 'red']);
  assert.match(s.reason, /Wiz Scan/);
  assert.equal(classifyPr(mine({ review: 'changes_requested', blockedBy: ['wiz-app[bot]'] }), ctx).label, 'Wiz findings');
});

test('Ready for review means out of draft, pipelines green (or none), and nothing blocking', () => {
  const base = { draft: false, ci: 'passing' as const, review: 'none' as const, merge: 'clean' as const };
  assert.equal(readyForReview(base), true);
  assert.equal(readyForReview({ ...base, ci: 'none' }), true);
  for (const over of [{ draft: true }, { ci: 'pending' as const }, { ci: 'failing' as const }, { review: 'changes_requested' as const }, { merge: 'conflicts' as const }, { labels: ['blocked'] }, { failingChecks: ['Wiz Scan'] }]) {
    assert.equal(readyForReview({ ...base, ...over }), false, JSON.stringify(over));
  }
});

test('The "Move to In Review" order shows only on a ready PR; on a draft or a failing one the PR\'s own state shows, and there is still one row', () => {
  const offer = { id: 'offer-review:ABC-9:acme/widget-api#196', key: 'ABC-9', pr: 'acme/widget-api#196', text: 'Move ABC-9 to In Review.', kind: 'offer-review' as const };
  const at = (over: Partial<PrInput>) => buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs: [mine({ number: 196, title: '[ABC-9] - Decouple', review: 'pending', ...over })], decisions: [offer] }).items;
  const failing = at({ ci: 'failing' });
  assert.deepEqual(failing.map((i) => [i.kind, i.state, i.lifecycleId]), [['pr', 'Pipelines Failed', undefined]]);
  const draft = at({ draft: true, ci: 'passing' });
  assert.deepEqual(draft.map((i) => [i.kind, i.group, i.state, i.lifecycleId]), [['pr', 'needs-you', 'Pipelines Passed', undefined]]);
  const running = at({ ci: 'pending' });
  assert.deepEqual(running.map((i) => [i.group, i.state]), [['watching', 'Pipelines Running']]);
  const ready = at({ ci: 'passing' });
  assert.deepEqual(ready.map((i) => [i.group, i.state, i.tone, i.lifecycleId]), [['needs-you', 'Ready to Review', 'green', offer.id]]);
  assert.deepEqual(buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs: [mine({ ci: 'passing', review: 'pending' })] }).items.map((i) => [i.group, i.state]), [['watching', 'Waiting on reviews']], 'no order (the ticket is In Review): Watching');
});

test('An older store\'s In Review orders, one per pull request of a ticket, show as ONE: the first stands for the ticket, the others are not rows of their own', () => {
  const at = (n: number) => `ghe.example.test/acme/r${n}`;
  const pr = (n: number) => ({ repo: at(n), number: n, title: `[ABC-9] part ${n}`, headRef: 'feature/ABC-9-x', author: 'alice-dev', createdAt: new Date(NOW - 86_400_000).toISOString(), draft: false, ci: 'passing' as const, review: 'none' as const, merge: 'clean' as const });
  const order = (n: number, t: number) => ({ id: `offer-review:ABC-9:acme/r${n}#${n}`, key: 'ABC-9', pr: `acme/r${n}#${n}`, text: 'Move ABC-9 to In Review.', kind: 'offer-review' as const, at: t });
  const q = buildQueue({ now: NOW, me: { github: 'alice-dev' }, prs: [pr(1), pr(2)], decisions: [order(2, NOW - 1000), order(1, NOW - 5000)] });
  const carrying = q.items.filter((i) => i.lifecycleId);
  assert.deepEqual(carrying.map((i) => [i.id, i.lifecycleId]), [[`${at(1)}#1`, 'offer-review:ABC-9:acme/r1#1']], 'the oldest order stands for the ticket');
  assert.ok(!q.items.some((i) => i.kind === 'decision'), 'the other order is not a row of its own');
});

// ---- Watching cannot hide a stuck pipeline ----------------------------------------------------------------------------

test('S10: pipelines Running come back to Needs you ("Pipelines not progressing") when no check started in 30 min, or one stays pending past 2 h', () => {
  assert.equal(PIPELINES_NOT_STARTED_MS, 30 * 60_000);
  assert.equal(PIPELINES_PENDING_MS, 2 * 3_600_000);
  const MIN = 60_000;
  for (const draft of [false, true]) {
    const base = { ci: 'pending' as const, draft };
    // Running as before: checks started, well inside the 2 h; or no data on the checks at all.
    assert.match(label(classifyPr(mine({ ...base, lastCommitAt: ago(20 * MIN), checksStarted: true }), ctx)), /^watching\/Pipelines Running\/blue$/);
    assert.match(label(classifyPr(mine({ ...base }), ctx)), /^watching\/Pipelines Running\/blue$/, 'no lastCommitAt: nothing to measure, so Running as before');
    // No check started 31 min after the push: not progressing.
    const never = classifyPr(mine({ ...base, lastCommitAt: ago(31 * MIN), checksStarted: false }), ctx);
    assert.equal(label(never), 'needs-you/Pipelines not progressing/yellow');
    assert.match(never.reason, /no check has started/);
    // ...but 29 minutes is still inside the allowance, and a started check is not "never started".
    assert.equal(classifyPr(mine({ ...base, lastCommitAt: ago(29 * MIN), checksStarted: false }), ctx).label, 'Pipelines Running');
    assert.equal(classifyPr(mine({ ...base, lastCommitAt: ago(31 * MIN), checksStarted: true }), ctx).label, 'Pipelines Running');
    // A check pending past 2 h.
    const slow = classifyPr(mine({ ...base, lastCommitAt: ago(121 * MIN), checksStarted: true }), ctx);
    assert.equal(label(slow), 'needs-you/Pipelines not progressing/yellow');
    assert.match(slow.reason, /running for more than 2 hours/);
    assert.equal(classifyPr(mine({ ...base, lastCommitAt: ago(119 * MIN), checksStarted: true }), ctx).label, 'Pipelines Running');
  }
  // Only the person's own PR, and only while pending: a failing or passing one is classified as before.
  assert.equal(classifyPr(mine({ ci: 'failing', lastCommitAt: ago(5 * 3_600_000) }), ctx).label, 'Pipelines Failed');
});

test('Feedback on my PR that nobody answered (a review that only commented, or a comment) is Comments to address; a push or my reply answers it', () => {
  const at = (h: number): string => ago(h * 3_600_000);
  const fresh = classifyPr(mine({ lastCommitAt: at(4), authorRepliedAt: at(4), feedbackAt: at(3), feedbackBy: 'carol' }), ctx);
  assert.equal(fresh.id, 'comments-to-address');
  assert.equal(fresh.group, 'needs-you');
  assert.match(fresh.reason, /carol commented after your last push/);
  assert.equal(classifyPr(mine({ lastCommitAt: at(2), feedbackAt: at(3), feedbackBy: 'carol' }), ctx).id, 'waiting-on-reviews', 'pushed after it');
  assert.equal(classifyPr(mine({ lastCommitAt: at(4), authorRepliedAt: at(1), feedbackAt: at(3), feedbackBy: 'carol' }), ctx).id, 'waiting-on-reviews', 'replied after it');
  assert.equal(classifyPr(pr({ lastCommitAt: at(4), feedbackAt: at(3), feedbackBy: 'carol' }), ctx).id, 'needs-review', "someone else's PR: not mine to address");
});

test('My PR whose ticket\'s run is working shows Running with the run\'s stage; at a gate, or once the run ends, it follows its own state again', () => {
  const p = mine({ title: '[ABC-9] - Fix the job', review: 'approved', unresolvedThreads: 2 } as Partial<PrInput>);
  const row = (status: 'running' | 'waiting' | 'done', gate?: string) => buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs: [p], runs: [{ key: 'ABC-9', title: 'Fix the job', status, startedAt: ago(1000), stage: 'Development', ...(gate ? { gate } : {}) }] }).items.find((i) => i.kind === 'pr')!;
  const working = row('running');
  assert.equal(working.group, 'running');
  assert.equal(working.tone, 'blue');
  assert.equal(working.state, 'Development');
  assert.notEqual(row('waiting', 'planning').group, 'running', 'at a gate the run is its own Needs you row');
  assert.notEqual(row('done').state, 'Development');
});

test('Running checks are marked pending, a failed or passing CI is not', () => {
  const ci = (state: PrInput['ci']) => mergeability(mine({ ci: state })).checks.find((c) => c.id === 'ci')!;
  assert.equal(ci('pending').pending, true);
  assert.equal(ci('pending').ok, false, 'still not mergeable until it passes');
  assert.equal(ci('failing').pending, undefined);
  assert.equal(ci('passing').pending, undefined);
});

test('A backlog ticket the PO marked Backlog ready, or in a board column PO reads as Ready, is under Ready above Backlog', () => {
  const ready = { mode: 'labels' as const, name: 'backlog-ready' };
  const q = buildQueue({
    now: NOW,
    me: { jira: ME },
    ready,
    tickets: [ticket({ key: 'ABC-1', labels: ['backlog-ready'], priority: 'High' }), ticket({ key: 'ABC-2', labels: [], ready: true }), ticket({ key: 'ABC-3', labels: [] }), ticket({ key: 'ABC-4', labels: ['backlog-ready'], status: 'In Progress', assignee: 'bob' })],
  });
  const by = Object.fromEntries(q.items.map((i) => [i.key, i]));
  assert.deepEqual([by['ABC-1']!.group, by['ABC-1']!.state], ['ready', 'High'], 'its priority shows, as in Backlog');
  assert.equal(by['ABC-2']!.group, 'ready', 'a Ready column of the board');
  assert.equal(by['ABC-3']!.group, 'backlog');
  assert.equal(by['ABC-4']!.group, 'watching', 'started work is never Ready');
  assert.ok(q.items.indexOf(by['ABC-1']!) < q.items.indexOf(by['ABC-3']!), 'Ready comes before Backlog');
  assert.equal(q.counts.ready, 2);
  assert.equal(buildQueue({ now: NOW, me: { jira: ME }, tickets: [ticket({ labels: ['backlog-ready'] })] }).items[0]!.group, 'backlog', 'no rule, no Ready group');
});

test('The board\'s Ready mark survives the cockpit\'s board view, so the ticket lands under Ready', async () => {
  const { queueTicketOf } = await import('../cockpit/boardView.js');
  const t = queueTicketOf({ key: 'ABC-9', summary: 'Prioritized work', status: 'Open', assignee: null, labels: [], ready: true }, false);
  assert.equal(t.ready, true);
  assert.equal(buildQueue({ now: NOW, me: { jira: ME }, tickets: [t] }).items[0]!.group, 'ready');
});

test('A ticket waiting its turn in a mass Jira action is Running, Queued; a run of it keeps its own state', () => {
  const q = buildQueue({ now: NOW, me: { jira: ME }, tickets: [ticket({ key: 'ABC-1', labels: [] }), ticket({ key: 'ABC-2', labels: [] })], queued: ['abc-1'] });
  const one = q.items.find((i) => i.key === 'ABC-1')!;
  assert.deepEqual([one.group, one.state, one.stateId], ['running', 'Queued', 'queued']);
  assert.equal(q.items.find((i) => i.key === 'ABC-2')!.group, 'backlog');
});

test('Feedback after my last push is mine to address even when I never replied in the conversation', () => {
  const pr = { feedbackAt: '2026-12-02T13:56:15Z', lastCommitAt: '2026-12-02T13:24:48Z' };
  assert.equal(unansweredFeedback(pr), true);
  assert.equal(unansweredFeedback({ ...pr, authorRepliedAt: '2026-12-02T14:00:00Z' }), false);
  assert.equal(unansweredFeedback({ feedbackAt: pr.feedbackAt }), true, 'no commit time known either');
});

test('A branch behind its base blocks the merge even when GitHub calls it clean (no up-to-date rule), with how far behind', () => {
  const base = { ci: 'passing' as const, review: 'approved' as const, merge: 'clean' as const, draft: false, unresolvedThreads: 0, mergeStatus: 'clean', mergeable: true };
  assert.equal(mergeability(base).ok, true);
  assert.equal(mergeability({ ...base, behindBy: 0 }).ok, true);
  const behind = mergeability({ ...base, behindBy: 3 });
  assert.equal(behind.ok, false);
  assert.equal(behind.checks.find((c) => c.id === 'branch')!.text, 'Branch is 3 commits behind main');
  assert.equal(mergeability({ ...base, behindBy: 1 }).checks.find((c) => c.id === 'branch')!.text, 'Branch is 1 commit behind main');
});

test('"pending too long" counts from when the running check started and from the push (the PR opened), never from the commit\'s own date', () => {
  const MIN = 60_000;
  const base = { ci: 'pending' as const, draft: false, lastCommitAt: ago(200 * MIN), checksStarted: true };
  assert.equal(classifyPr(mine({ ...base, createdAt: ago(10 * MIN) }), ctx).label, 'Pipelines Running', 'committed 3 h ago, pushed and opened 10 min ago');
  assert.equal(classifyPr(mine({ ...base, createdAt: ago(300 * MIN), checksSince: ago(15 * MIN) }), ctx).label, 'Pipelines Running', 'its checks started 15 min ago');
  const slow = classifyPr(mine({ ...base, createdAt: ago(300 * MIN), checksSince: ago(130 * MIN) }), ctx);
  assert.equal(label(slow), 'needs-you/Pipelines not progressing/yellow');
  assert.match(slow.reason, /running for more than 2 hours \(since \d\d:\d\d UTC\)/);
  assert.equal(classifyPr(mine({ ...base, checksStarted: false, createdAt: ago(10 * MIN) }), ctx).label, 'Pipelines Running', 'not started: counted from the opening');
});

test('A "behind main" read that failed is unknown, not up to date: Merge is off with the reason; a read that succeeded behind 0 is green', () => {
  const clean = { ci: 'passing', review: 'approved', draft: false, merge: 'clean', mergeStatus: 'clean', mergeable: true, unresolvedThreads: 0 } as const;
  assert.equal(mergeability({ ...clean, behindBy: 0 }).ok, true);
  const unknown = mergeability({ ...clean, behindUnknown: true });
  assert.equal(unknown.ok, false, 'unknown disables Merge');
  assert.match(unknown.reason, /Could not check whether the branch is behind main \(retry\)/);
  assert.equal(mergeability({ ...clean, behindUnknown: true, behindBy: 0 }).ok, false);
});

import { authorAnsweredMyChanges } from './states.js';

test('Someone else\'s PR is a re-review when its author answered my standing change request in comments, without a new commit', () => {
  const t = (h: number): string => new Date(Date.parse('2026-12-10T10:00:00Z') + h * 3_600_000).toISOString();
  assert.equal(authorAnsweredMyChanges({ changesRequestedAt: t(0), myActivityAt: t(0), authorRepliedAt: t(2) }), true);
  assert.equal(authorAnsweredMyChanges({ changesRequestedAt: t(0), myActivityAt: t(3), authorRepliedAt: t(2) }), false, 'I already looked after the answer');
  assert.equal(authorAnsweredMyChanges({ changesRequestedAt: t(5), myActivityAt: t(1), authorRepliedAt: t(6) }), false, 'the standing change request is someone else\'s');
  assert.equal(authorAnsweredMyChanges({ myActivityAt: t(0), authorRepliedAt: t(2) }), false, 'no change request: a reply is not a reason');
});
