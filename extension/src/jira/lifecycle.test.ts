// The ticket lifecycle sync: the transition mapping, idempotency (never at or past the target, one comment per merge), consent on each
// path (start = the click; a J.O.B.S PR = its approval; an outside PR = an offer; a merge = a decision, unless autoTransitions), the
// comment length cap and the plain-language check.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { MemoryTransitionMemory } from '../viewers/transitions.js';
import { FakeJira, restIssue } from './fakeJira.js';
import {
  acceptanceLines,
  atOrPast,
  capComment,
  draftMergeComment,
  FileLifecycleMemory,
  LIFECYCLE_FILE,
  MemoryLifecycleMemory,
  planStep,
  plainLanguageProblems,
  statusLevel,
  templateComment,
  ticketKeyOfPr,
  TicketLifecycle,
  boardLevel,
  boardTransition,
  type LifecycleConfig,
  type MergeCommentAsk,
} from './lifecycle.js';
import type { JiraTransition } from './types.js';

const PR = { repo: 'acme/widget-api', number: 7, url: 'https://ghe.example.test/acme/widget-api/pull/7', title: '[ABC-1] - Add retries' };
const ALL: JiraTransition[] = [
  { id: '11', name: 'In Progress' },
  { id: '21', name: 'In Review' },
  { id: '31', name: 'Done' },
];

function rig(opts: { status?: string; category?: string; auto?: boolean; ask?: MergeCommentAsk; transitions?: JiraTransition[]; names?: Record<string, string[]>; choose?: string } = {}) {
  const jira = new FakeJira({
    issues: { 'ABC-1': restIssue('ABC-1', { status: { name: opts.status ?? 'To Do', ...(opts.category ? { statusCategory: { key: opts.category } } : {}) } }) },
    transitions: { default: opts.transitions ?? ALL },
  });
  const memory = new MemoryLifecycleMemory();
  const transitionMemory = new MemoryTransitionMemory();
  const toasts: { text: string; tone: string }[] = [];
  const asked: string[] = [];
  const config: LifecycleConfig = { transitions: opts.names ?? {}, autoTransitions: opts.auto ?? false };
  const life = new TicketLifecycle({
    jira,
    config: () => config,
    memory,
    transitionMemory,
    chooseTransition: async (_k, step, available) => (asked.push(`${step}:${available.map((a) => a.name).join('|')}`), opts.choose),
    ...(opts.ask ? { commentAsk: opts.ask } : {}),
    notify: (text, tone) => void toasts.push({ text, tone }),
    trace: () => undefined,
    now: () => 1000,
  });
  return { life, jira, memory, transitionMemory, toasts, asked, config };
}

const good: MergeCommentAsk = { ask: async () => ({ ok: true, text: 'Retries are now part of the product. Customers will see fewer failed requests. The work has been merged.' }) };

// ---- the mapping and the position of a status ---------------------------------------------------------------------------------

test('status level: the category decides, a name tells in progress from in review', () => {
  assert.equal(statusLevel({ name: 'To Do', category: 'new' }), 0);
  assert.equal(statusLevel({ name: 'Backlog' }), 0);
  assert.equal(statusLevel({ name: 'In Progress', category: 'indeterminate' }), 1);
  assert.equal(statusLevel({ name: 'Code Review', category: 'indeterminate' }), 2);
  assert.equal(statusLevel({ name: 'Selected for Development', category: 'new' }), 0, 'the category says it has not started');
  assert.equal(statusLevel({ name: 'Ready for QA' }), 2, 'a review-like name with no category');
  // A test stage is past the review: a Defect "In Test" is not moved back to review, and nothing is asked.
  for (const name of ['In Test', 'Ready for Test', 'Test', 'UAT', 'In QA']) assert.equal(statusLevel({ name, category: 'indeterminate' }), 2, name);
  assert.equal(atOrPast('review', { name: 'In Test', category: 'indeterminate' }), true);
  assert.equal(statusLevel({ name: 'Contest entries', category: 'indeterminate' }), 1, 'a word that only contains "test" is not a test stage');
  assert.equal(statusLevel({ name: 'Waiting' }), 0, 'an unknown name with no category stays at the start');
  assert.equal(statusLevel({ name: 'Anything', category: 'done' }), 3);
  assert.equal(statusLevel({ name: 'Closed' }), 3);
});

test('at or past: a step is never repeated or undone', () => {
  assert.equal(atOrPast('start', { name: 'To Do' }), false);
  assert.equal(atOrPast('start', { name: 'In Progress' }), true);
  assert.equal(atOrPast('start', { name: 'In Review' }), true, 'past start');
  assert.equal(atOrPast('review', { name: 'In Progress' }), false);
  assert.equal(atOrPast('review', { name: 'Done' }), true, 'past review');
  assert.equal(atOrPast('done', { name: 'In Review' }), false);
  assert.equal(atOrPast('done', { name: 'Closed' }), true);
});

test('mapping: configured names win, in order; the defaults are the usual workflow words; an unknown name asks', () => {
  const todo = { name: 'To Do' };
  const defaults = planStep('start', todo, ALL, {}, undefined);
  assert.deepEqual(defaults.kind === 'move' && defaults.transition.name, 'In Progress');
  const custom = planStep('review', { name: 'In Progress' }, [{ id: '5', name: 'Send to QA' }, { id: '6', name: 'In Review' }], { review: ['send to qa'] }, undefined);
  assert.deepEqual(custom.kind === 'move' && custom.transition.id, '5', 'case-insensitive, and the configured name beats the default');
  const unknown = planStep('done', { name: 'In Review' }, [{ id: '1', name: 'Reopen' }], {}, undefined);
  assert.equal(unknown.kind, 'ask');
  assert.equal(planStep('done', { name: 'Done' }, ALL, {}, undefined).kind, 'skip');
  const remembered = planStep('done', { name: 'In Review' }, [{ id: '9', name: 'Ship it' }], {}, 'ship it');
  assert.equal(remembered.kind === 'move' && remembered.via, 'remembered');
});

test('No transition named like the step: the board column it leads to decides (In Review holds "In Test"), else one target that reads as the step', () => {
  const offered: JiraTransition[] = [
    { id: '1', name: 'Open', to: 'Open', toId: '10' },
    { id: '2', name: 'In Test', to: 'In Test', toId: '30' },
    { id: '3', name: 'In Progress', to: 'In Progress', toId: '20' },
    { id: '4', name: 'Pending', to: 'Pending', toId: '25' },
    { id: '5', name: 'Resolve', to: 'Resolved', toId: '40' },
  ];
  const columns = [
    { name: 'Prioritized', statusIds: ['10'] },
    { name: 'In Progress', statusIds: ['20', '25'] },
    { name: 'In Review', statusIds: ['30'] },
    { name: 'Done', statusIds: ['40'] },
  ];
  assert.equal(boardTransition('review', offered, columns)?.name, 'In Test');
  assert.equal(boardTransition('done', offered, columns)?.name, 'Resolve');
  assert.equal(boardTransition('review', offered, undefined)?.name, 'In Test', 'without the board: the one target that reads as a review');
  assert.equal(boardTransition('review', [{ id: '1', name: 'Reopen' }, { id: '2', name: 'Hold' }], columns), undefined, 'nothing leads there: asked');
  assert.equal(boardTransition('review', [{ id: '1', name: 'QA', to: 'In QA' }, { id: '2', name: 'UAT', to: 'UAT' }], undefined), undefined, 'two candidates and no board: asked');
});

test('A review move whose transition is not named like it follows the board and asks nothing; the board is read again next time, nothing is kept for good', async () => {
  const offered: JiraTransition[] = [{ id: '3', name: 'In Progress', to: 'In Progress' }, { id: '7', name: 'In Test', to: 'In Test' }];
  const r = rig({ status: 'In Progress', transitions: offered });
  const out = await r.life.moveTo('ABC-1', 'review', 'run-1');
  assert.equal(out.status, 'moved');
  assert.deepEqual(r.asked, []);
  assert.equal(r.transitionMemory.recall('ABC', 'review'), undefined);
});

// ---- Start: the click is the consent -------------------------------------------------------------------------------------------

test('start: moves To Do to In Progress with no approval question, naming the run (the client puts the marker on it)', async () => {
  const r = rig();
  const out = await r.life.start('ABC-1', 'run-1');
  assert.equal(out.status, 'moved');
  const t = r.jira.of('transition')[0]!;
  assert.deepEqual([t.args.key, t.args.to, t.args.runId], ['ABC-1', { id: '11' }, 'run-1']);
  assert.equal(r.toasts.length, 0);
});

test('start is idempotent: a ticket already in progress, in review or done is not moved again', async () => {
  for (const status of ['In Progress', 'In Review', 'Done']) {
    const r = rig({ status });
    const out = await r.life.start('ABC-1', 'run-1');
    assert.equal(out.status, 'already', status);
    assert.equal(r.jira.writes().length, 0, status);
  }
});

test('start with an unknown workflow asks ONCE which transition means it, remembers the answer, and writes nothing until then', async () => {
  const odd: JiraTransition[] = [{ id: '3', name: 'Begin work' }, { id: '4', name: 'Abandon' }];
  const none = rig({ transitions: odd });
  const declined = await none.life.start('ABC-1', 'run-1');
  assert.equal(declined.status, 'unknown');
  assert.equal(none.jira.writes().length, 0);
  assert.deepEqual(none.asked, ['start:Begin work|Abandon']);

  const picked = rig({ transitions: odd, choose: 'Begin work' });
  assert.equal((await picked.life.start('ABC-1', 'run-1')).status, 'moved');
  assert.equal(picked.transitionMemory.recall('ABC', 'start'), 'Begin work');
  // The next ticket of the project is not asked again.
  const again = new TicketLifecycle({ jira: picked.jira, config: () => picked.config, memory: new MemoryLifecycleMemory(), transitionMemory: picked.transitionMemory, chooseTransition: async () => { throw new Error('must not ask again'); }, notify: () => undefined, trace: () => undefined });
  picked.jira.status.clear();
  assert.equal((await again.start('ABC-1', 'run-2')).status, 'moved');
});

test('a Jira failure while reading or moving is reported, not thrown, and nothing is claimed', async () => {
  const read = rig();
  const bad = new TicketLifecycle({ jira: new FakeJira({ fail: { issue: new Error('HTTP 503') } }), config: () => read.config, memory: read.memory, transitionMemory: read.transitionMemory, chooseTransition: async () => undefined, notify: () => undefined, trace: () => undefined });
  assert.match((await bad.start('ABC-1', 'r')).status, /error/);
  const write = new TicketLifecycle({ jira: new FakeJira({ issues: { 'ABC-1': restIssue('ABC-1') }, fail: { transition: new Error('HTTP 400: Transition not valid') } }), config: () => read.config, memory: read.memory, transitionMemory: read.transitionMemory, chooseTransition: async () => undefined, notify: () => undefined, trace: () => undefined });
  const out = await write.start('ABC-1', 'r');
  assert.equal(out.status, 'error');
  assert.match(out.status === 'error' ? out.message : '', /Transition not valid/);
});

// ---- a PR opened by J.O.B.S ----------------------------------------------------------------------------------------------------

test('a PR J.O.B.S opened: the approval says it opens as a draft and when the ticket moves; opening moves nothing; readyForReview moves it', async () => {
  const r = rig({ status: 'In Progress' });
  assert.match(r.life.reviewApprovalLine('ABC-1'), /opens as a draft[\s\S]*marked ready for review[\s\S]*ABC-1 moves to In Review in Jira/);
  const out = await r.life.pullRequestOpenedByJobs('ABC-1', PR, 'run-2');
  assert.equal(out.status, 'skipped');
  assert.match(out.message, /once acme\/widget-api#7 is green and ready for review/);
  assert.equal(r.jira.writes().length, 0, 'nothing moved at opening');
  assert.ok(r.life.openedByJobs('acme/widget-api#7'));
  const moved = await r.life.readyForReview('ABC-1', 'run-3');
  assert.equal(moved.status, 'moved');
  assert.deepEqual(r.jira.of('transition')[0]!.args.to, { id: '21' });
});

test('the review line names the configured first review transition', () => {
  const r = rig({ names: { review: ['Ready for Code Review', 'In Review'] } });
  assert.match(r.life.reviewApprovalLine('ABC-1'), /to Ready for Code Review/);
});

// ---- a PR opened elsewhere, linked by key ---------------------------------------------------------------------------------------

test('an outside PR is an OFFER: nothing is written until the person accepts; accepting moves the ticket once', async () => {
  const r = rig({ status: 'In Progress' });
  const out = await r.life.pullRequestSeen('ABC-1', PR, 'run-3');
  assert.equal(out.status, 'offered');
  assert.equal(r.jira.writes().length, 0, 'no write without a yes');
  assert.deepEqual(r.toasts.map((t) => t.tone), ['needs_you']);
  // the offer also says where Jira has the ticket (updated on purpose).
  assert.match(r.toasts[0]!.text, /^Pull request #7 is open for ABC-1, but Jira still says In Progress\. Move ABC-1 to In Review\.$/, '2026-10-27: an order, not a question');
  assert.equal(r.life.items().length, 1);
  // The same PR seen again on the next poll: the same offer, not a second one.
  assert.equal((await r.life.pullRequestSeen('ABC-1', PR, 'run-4')).status, 'skipped');
  assert.equal(r.life.items().length, 1);
  const accepted = await r.life.accept(r.life.items()[0]!.id, 'run-5');
  assert.equal(accepted.status, 'moved');
  assert.equal(r.jira.of('transition').length, 1);
  assert.equal(r.life.items().length, 0);
});

test('Flow carries an order out as the status only: a Done goes without the note nobody approved, once, and a refused move keeps its order', async () => {
  const r = rig({ status: 'In Review' });
  const out = await r.life.pullRequestMerged('ABC-1', PR, 'abc1234', { files: 2 } as never, 'run-1');
  assert.equal(out.status, 'decision');
  assert.equal((await r.life.carry(r.life.items()[0]!.id, 'flow-1')).status, 'moved');
  assert.equal(r.jira.of('comment').length, 0, 'no note is posted');
  assert.equal(r.jira.of('transition')[0]!.args.comment, undefined);
  assert.equal(r.life.items().length, 0);
  assert.equal((await r.life.pullRequestMerged('ABC-1', PR, 'abc1234', { files: 2 } as never, 'run-2')).status, 'already', 'the same merge never asks again');
});

test('Flow asks nothing: a project with no status for a review keeps the ticket where it is, until the pull request changes', async () => {
  const transitions = ALL.filter((x) => !/review/i.test(`${x.name} ${x.to ?? ''}`));
  const r = rig({ status: 'In Progress', transitions, choose: transitions[0]!.name });
  await r.life.pullRequestSeen('ABC-1', PR, 'run-1', 'aaa');
  const id = r.life.items()[0]!.id;
  const out = await r.life.carry(id, 'flow-1');
  assert.equal(out.status, 'already');
  assert.match((out as { message: string }).message, /no status for a review on ABC-1: it stays where it is/);
  assert.deepEqual([r.asked.length, r.jira.writes().length, r.life.items().length], [0, 0, 0], 'no question, no write, no order left');
  assert.equal((await r.life.pullRequestSeen('ABC-1', PR, 'run-2', 'aaa')).status, 'skipped', 'the same head does not bring it back');
  // the same click by a person still asks, once
  await r.life.pullRequestSeen('ABC-1', PR, 'run-3', 'bbb');
  await r.life.accept(r.life.items()[0]!.id, 'run-4');
  assert.equal(r.asked.length, 1);
});

test('a PR on a ticket already in review (or done) orders nothing; a PR J.O.B.S opened is ordered like any other (2026-10-27: opening no longer moves it)', async () => {
  for (const status of ['In Review', 'Done']) {
    const r = rig({ status });
    assert.equal((await r.life.pullRequestSeen('ABC-1', PR, 'r')).status, 'already', status);
    assert.equal(r.life.items().length, 0);
  }
  const mine = rig({ status: 'In Progress' });
  mine.memory.markOpenedByJobs('acme/widget-api#7');
  assert.equal((await mine.life.pullRequestSeen('ABC-1', PR, 'r')).status, 'offered');
  assert.equal(mine.life.items().length, 1);
});

test('declining an offer writes nothing', async () => {
  const r = rig({ status: 'In Progress' });
  await r.life.pullRequestSeen('ABC-1', PR, 'r');
  r.life.decline(r.life.items()[0]!.id);
  assert.equal(r.life.items().length, 0);
  assert.equal(r.jira.writes().length, 0);
});

test('autoTransitions (opt-in) moves it at once and says so in a toast; the default never does', async () => {
  const auto = rig({ status: 'In Progress', auto: true });
  const out = await auto.life.pullRequestSeen('ABC-1', PR, 'r');
  assert.equal(out.status, 'moved');
  assert.match(auto.toasts[0]!.text, /moved to In Review because acme\/widget-api#7 was opened \(jobs\.jira\.autoTransitions is on\)/);
  assert.equal(auto.life.items().length, 0);
});

// ---- a merge -----------------------------------------------------------------------------------------------------------------

test('a merge is a DECISION by default: the drafted comment is shown, and nothing is written until the person accepts', async () => {
  const r = rig({ status: 'In Review', ask: good });
  const out = await r.life.pullRequestMerged('ABC-1', PR, 'abc123', { summary: 'Add retries', acceptance: ['Retries up to three times'] }, 'run-6');
  assert.equal(out.status, 'decision');
  assert.equal(r.jira.writes().length, 0);
  const item = r.life.items()[0]!;
  assert.equal(item.kind, 'decide-done');
  assert.equal(item.commentSource, 'model');
  assert.match(item.comment!, /^Retries are now part of the product\./);
  assert.match(r.toasts[0]!.text, /^acme\/widget-api#7 was merged\. Move ABC-1 to Done, with this note\.$/, '2026-10-27: an order, not a question');
  const done = await r.life.accept(item.id, 'run-7');
  assert.equal(done.status, 'done');
  const t = r.jira.of('transition');
  assert.equal(t.length, 1);
  assert.deepEqual(t[0]!.args.to, { id: '31' });
  assert.equal(t[0]!.args.comment, item.comment, 'the note rides on the Done transition (the client puts the marker after it)');
  assert.equal(r.jira.of('comment').length, 0);
});

test('one merge gets ONE comment: the same PR and merge SHA is never commented twice, another merge is its own', async () => {
  const r = rig({ status: 'In Review', ask: good, auto: true });
  assert.equal((await r.life.pullRequestMerged('ABC-1', PR, 'sha-1', { summary: 's', acceptance: [] }, 'r')).status, 'done');
  assert.equal((await r.life.pullRequestMerged('ABC-1', PR, 'sha-1', { summary: 's', acceptance: [] }, 'r')).status, 'already');
  assert.equal(r.jira.writes().length, 1);
  // The ticket was reopened and the PR merged again with another SHA: a new merge, a new note (the ticket is Done, so the note only).
  const second = await r.life.pullRequestMerged('ABC-1', PR, 'sha-2', { summary: 's', acceptance: [] }, 'r');
  assert.equal(second.status, 'done');
  assert.equal(r.jira.of('comment').length, 1, 'already Done: a note without a second transition');
  assert.equal(r.jira.of('transition').length, 1);
});

test('the same merge seen twice while its decision waits makes ONE decision', async () => {
  const r = rig({ status: 'In Review', ask: good });
  await r.life.pullRequestMerged('ABC-1', PR, 'sha-1', { summary: 's', acceptance: [] }, 'r');
  assert.equal((await r.life.pullRequestMerged('ABC-1', PR, 'sha-1', { summary: 's', acceptance: [] }, 'r')).status, 'already');
  assert.equal(r.life.items().length, 1);
});

test('declining the decision writes nothing and the question does not come back for that merge', async () => {
  const r = rig({ status: 'In Review', ask: good });
  await r.life.pullRequestMerged('ABC-1', PR, 'sha-1', { summary: 's', acceptance: [] }, 'r');
  r.life.decline(r.life.items()[0]!.id);
  assert.equal(r.jira.writes().length, 0);
  assert.equal((await r.life.pullRequestMerged('ABC-1', PR, 'sha-1', { summary: 's', acceptance: [] }, 'r')).status, 'already');
  assert.equal(r.life.items().length, 0);
});

test('autoTransitions on a merge: Done and the note at once, a toast, no decision item', async () => {
  const r = rig({ status: 'In Review', ask: good, auto: true });
  const out = await r.life.pullRequestMerged('ABC-1', PR, 'sha-1', { summary: 's', acceptance: [] }, 'run-8');
  assert.equal(out.status, 'done');
  assert.equal(r.jira.of('transition').length, 1);
  assert.match(r.toasts[0]!.text, /ABC-1 marked Done and commented/);
  assert.equal(r.life.items().length, 0);
});

test('a merge on a ticket with no usable Done transition is an error that says so, and is not counted as commented', async () => {
  const r = rig({ status: 'In Review', ask: good, auto: true, transitions: [{ id: '1', name: 'Reopen' }] });
  const out = await r.life.pullRequestMerged('ABC-1', PR, 'sha-1', { summary: 's', acceptance: [] }, 'r');
  assert.equal(out.status, 'error');
  assert.equal(r.jira.writes().length, 0);
  assert.equal(r.memory.commented('acme/widget-api#7@sha-1'), false, 'so a later attempt can still do it');
});

test('the person can edit the drafted note before accepting', async () => {
  const r = rig({ status: 'In Review', ask: good });
  await r.life.pullRequestMerged('ABC-1', PR, 'sha-1', { summary: 's', acceptance: [] }, 'r');
  const id = r.life.items()[0]!.id;
  assert.equal(r.life.edit(id, 'Customers can now retry failed requests.'), true);
  await r.life.accept(id, 'r');
  assert.equal(r.jira.of('transition')[0]!.args.comment, 'Customers can now retry failed requests.');
});

// ---- the comment: cap and plain language ---------------------------------------------------------------------------------------

test('the comment is capped at three sentences and 400 characters, quotes and bullets removed', () => {
  assert.equal(capComment('"One. Two. Three. Four. Five."'), 'One. Two. Three.');
  assert.equal(capComment('- First thing done.\n- Second thing done.'), 'First thing done. Second thing done.');
  assert.equal(capComment('# Heading\nThe work is done.'), 'Heading The work is done.');
  const long = `${'Word '.repeat(30).trim()}. ${'Another '.repeat(30).trim()}. Short end.`;
  assert.ok(capComment(long).length <= 400);
  assert.ok(capComment(long).split(/[.!?]/).filter(Boolean).length <= 2, 'whole sentences are dropped, never cut mid-sentence');
  assert.equal(capComment(`${'x'.repeat(500)}.`), '', 'one sentence over the cap is unusable');
  assert.equal(capComment('   '), '');
});

test('plain language: code names, paths, file names, quotes, ticket keys, versions and stack terms are all caught', () => {
  const bad: [string, RegExp][] = [
    ['Fixed `retryCount` handling.', /code quotes/],
    ['Changed src/api/client.ts to retry.', /a path/],
    ['Updated config.yaml for staging.', /a file name/],
    ['The fetchWidget function now retries.', /a code name/],
    ['The retry_count is higher.', /a code name/],
    ['It calls getWidget() twice.', /a code name/],
    ['Done for ABC-123.', /a ticket key/],
    ['Released in 2.4.1.', /a version number/],
    ['The new endpoint is faster.', /technical term \(endpoint\)/],
    ['The refactor cleaned up the API.', /technical term/],
    ['Merged the pull request.', /technical term \(pull request\)/],
  ];
  for (const [text, re] of bad) assert.match(plainLanguageProblems(text).join(', '), re, text);
  for (const ok of ['Customers will now see fewer failed requests when the service is busy.', 'The work is finished and merged.', 'Support can export the monthly report without waiting.']) assert.deepEqual(plainLanguageProblems(ok), [], ok);
});

test('the fixed note is itself plain, with or without a usable title', () => {
  for (const title of ['', 'Add retries', 'Refactor the fetchWidget() call in src/api/client.ts', 'ABC-123 fix']) {
    const t = templateComment(title);
    assert.deepEqual(plainLanguageProblems(t), [], `${title} -> ${t}`);
    assert.ok(t.split(/(?<=[.!?])\s+/).length <= 3);
    assert.ok(t.length <= 400);
  }
  assert.match(templateComment('Add retries'), /"Add retries" is finished/);
  assert.doesNotMatch(templateComment('Refactor the fetchWidget() call'), /fetchWidget/);
});

test('draft: the model words are used when plain; the fixed note replaces a draft with code words, an empty one, a failure and no model', async () => {
  const facts = { title: 'Add retries', summary: 'Add retries', acceptance: ['Retries up to three times'] };
  const asked: { PR_BLOCK: string; ACC_BLOCK: string }[] = [];
  const spy = (text: string): MergeCommentAsk => ({ ask: async (v) => (asked.push(v), { ok: true, text }) });
  const model = await draftMergeComment(spy('Failed requests are now retried. Customers will notice fewer errors.'), facts);
  assert.equal(model.source, 'model');
  assert.match(asked[0]!.PR_BLOCK, /Ticket: Add retries[\s\S]*Pull request: Add retries/);
  assert.match(asked[0]!.ACC_BLOCK, /- Retries up to three times/);
  for (const [name, ask] of [
    ['code words', spy('Updated `src/retry.ts` so fetchWidget() retries.')],
    ['empty', spy('   ')],
    ['too long', spy(`${'x'.repeat(500)}.`)],
    ['not ok', { ask: async () => ({ ok: false as const, message: 'budget reached' }) }],
    ['throws', { ask: async () => { throw new Error('model exploded'); } }],
  ] as const) {
    const d = await draftMergeComment(ask, facts);
    assert.equal(d.source, 'template', name);
    assert.deepEqual(plainLanguageProblems(d.text), [], name);
  }
  assert.equal((await draftMergeComment(undefined, facts)).source, 'template');
});

test('acceptance lines come from under the heading, bullets and numbers', () => {
  assert.deepEqual(acceptanceLines('Why.\n\n## Acceptance Criteria\n- one\n- [x] two\n3. three\n\n## Notes\n- not this'), ['one', 'two', 'three']);
  assert.deepEqual(acceptanceLines('no heading here'), []);
});

// ---- memory ---------------------------------------------------------------------------------------------------------------------

test('the memory survives a restart (a file in storage), and an unreadable file is nothing remembered', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-life-'));
  try {
    const a = new FileLifecycleMemory(dir);
    a.markCommented('o/r#1@abc');
    a.markOpenedByJobs('o/r#2');
    a.put({ id: 'x', kind: 'offer-review', key: 'ABC-1', pr: 'o/r#3', text: 't', at: 1 });
    const b = new FileLifecycleMemory(dir);
    assert.ok(b.commented('o/r#1@abc') && b.openedByJobs('o/r#2'));
    assert.equal(b.items().length, 1);
    assert.equal(b.put({ id: 'x', kind: 'offer-review', key: 'ABC-1', pr: 'o/r#3', text: 't', at: 2 }), false, 'the same id is not stored twice');
    fs.writeFileSync(path.join(dir, LIFECYCLE_FILE), '{not json');
    assert.equal(new FileLifecycleMemory(dir).commented('o/r#1@abc'), false);
    fs.writeFileSync(path.join(dir, LIFECYCLE_FILE), JSON.stringify({ version: 9, items: 'nope' }));
    assert.equal(new FileLifecycleMemory(dir).items().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the ticket key of a PR: the branch first, then the title; a lower-case word-number is not a key', () => {
  assert.equal(ticketKeyOfPr('feature/ABC-123-add-retries', 'something'), 'ABC-123');
  assert.equal(ticketKeyOfPr('main', '[XYZ-9] - A title'), 'XYZ-9');
  assert.equal(ticketKeyOfPr('release-2026', 'Release 2026'), undefined);
  assert.equal(ticketKeyOfPr(undefined, undefined), undefined);
});


test('Not now to In Review: the same head is not offered again; a new commit is; an unknown head after a known decline is not', async () => {
  const r = rig({ status: 'In Progress' });
  assert.equal((await r.life.pullRequestSeen('ABC-1', PR, 'r', 'sha-1')).status, 'offered');
  assert.equal(r.life.items()[0]!.head, 'sha-1');
  r.life.decline(r.life.items()[0]!.id);
  assert.equal(r.memory.declinedAt('acme/widget-api#7'), 'sha-1');
  assert.equal((await r.life.pullRequestSeen('ABC-1', PR, 'r', 'sha-1')).status, 'skipped', 'same head: still Not now');
  assert.equal((await r.life.pullRequestSeen('ABC-1', PR, 'r')).status, 'skipped', 'head not known: not asked');
  assert.equal((await r.life.pullRequestSeen('ABC-1', PR, 'r', 'sha-2')).status, 'offered', 'a new commit: asked again');
  assert.equal(r.jira.writes().length, 0);
});

test('a merge drops an unanswered In Review offer for that PR; the Done question with its plain note takes its place', async () => {
  const r = rig({ status: 'In Progress', ask: good });
  await r.life.pullRequestSeen('ABC-1', PR, 'r', 'sha-1');
  const out = await r.life.pullRequestMerged('ABC-1', PR, 'm1', { summary: 'Add retries', acceptance: [] }, 'r');
  assert.equal(out.status, 'decision');
  assert.deepEqual(r.life.items().map((i) => i.kind), ['decide-done']);
  assert.match(r.life.items()[0]!.comment ?? '', /Retries are now part of the product/);
});


import { orderLabel, ORDER_STEP } from './lifecycle.js';
import { ORDER_LABELS } from '../queue/states.js';

test('Commits on my branch while Jira says not started is ONE "Move to In Progress" order; accepting moves the ticket; nothing before', async () => {
  const r = rig({ status: 'To Do' });
  const out = await r.life.workStarted('ABC-1', 'feature/ABC-1-retries', 'r');
  assert.equal(out.status, 'offered');
  assert.equal((await r.life.workStarted('ABC-1', 'feature/ABC-1-retries', 'r')).status, 'skipped', 'one order per ticket');
  const [item] = r.life.items();
  assert.deepEqual([item!.id, item!.kind, item!.branch], ['order-start:ABC-1', 'order-start', 'feature/ABC-1-retries']);
  assert.equal(item!.text, 'feature/ABC-1-retries has commits for ABC-1, but Jira still says To Do. Move ABC-1 to In Progress.');
  assert.deepEqual(r.toasts.map((t) => t.tone), ['needs_you']);
  assert.equal(r.jira.writes().length, 0, 'an order writes nothing until it is carried out');
  const done = await r.life.accept(item!.id, 'r');
  assert.equal(done.status, 'moved');
  assert.equal(r.life.items().length, 0);
});

test('No In Progress order for a ticket already started or past it; with autoTransitions it is moved at once', async () => {
  for (const status of ['In Progress', 'In Review', 'Done']) assert.equal((await rig({ status }).life.workStarted('ABC-1', 'b', 'r')).status, 'already', status);
  const auto = rig({ status: 'To Do', auto: true });
  assert.equal((await auto.life.workStarted('ABC-1', 'b', 'r')).status, 'moved');
  assert.equal(auto.life.items().length, 0);
});

test('Settle clears the In Progress and In Review orders whose ticket got there another way; a Done order stays until its note is posted', async () => {
  const r = rig({ status: 'To Do' });
  await r.life.workStarted('ABC-1', 'b', 'r');
  r.memory.put({ id: 'offer-review:ABC-1:acme/widget-api#7', kind: 'offer-review', key: 'ABC-1', pr: 'acme/widget-api#7', text: 't', at: 1 });
  r.memory.put({ id: 'decide-done:ABC-1:x', kind: 'decide-done', key: 'ABC-1', pr: 'acme/widget-api#7', text: 't', comment: 'c', mergeKey: 'x', at: 1 });
  assert.equal(await r.life.settle(), 0, 'Jira still says To Do: every order stays');
  r.jira.status.set('ABC-1', 'In Progress');
  assert.equal(await r.life.settle(), 1);
  assert.deepEqual(r.life.items().map((i) => i.kind).sort(), ['decide-done', 'offer-review']);
  r.jira.status.set('ABC-1', 'Done');
  assert.equal(await r.life.settle(), 1);
  assert.deepEqual(r.life.items().map((i) => i.kind), ['decide-done']);
});

test('Every order is named "Move to <status>", the same in the engine and on the queue\'s pill, and none is a question', () => {
  for (const kind of Object.keys(ORDER_STEP) as (keyof typeof ORDER_STEP)[]) {
    assert.equal(orderLabel(kind), ORDER_LABELS[kind]);
    assert.match(orderLabel(kind), /^Move to (In Progress|In Review|Done)$/);
  }
});

test('A ticket\'s pull requests move as a whole: ONE In Review order for the ticket; carrying it out clears every PR\'s order (an older store\'s too)', async () => {
  const r = rig({ status: 'In Progress' });
  const prs = [7, 8, 9].map((n) => ({ repo: `acme/r${n}`, number: n, title: `[ABC-1] part ${n}` }));
  assert.equal((await r.life.pullRequestSeen('ABC-1', prs[0]!, 'r1')).status, 'offered');
  const second = await r.life.pullRequestSeen('ABC-1', prs[1]!, 'r2');
  assert.equal(second.status, 'skipped');
  assert.match('message' in second ? second.message : '', /already has its In Review order \(raised by acme\/r7#7\); its pull requests move together/);
  assert.equal(r.life.items().length, 1, 'one order, not one per pull request');
  assert.equal(r.toasts.length, 1, 'asked once');
  // An older store held one order per pull request: carrying out any of them clears them all, with ONE Jira move.
  r.memory.put({ id: 'offer-review:ABC-1:acme/r9#9', kind: 'offer-review', key: 'ABC-1', pr: 'acme/r9#9', text: 'Move ABC-1 to In Review.', at: 900 });
  r.memory.put({ id: 'order-start:ABC-2', kind: 'order-start', key: 'ABC-2', pr: '', branch: 'b', text: 'other ticket', at: 900 });
  assert.equal((await r.life.accept('offer-review:ABC-1:acme/r9#9', 'r3')).status, 'moved');
  assert.equal(r.jira.of('transition').length, 1);
  assert.deepEqual(r.life.items().map((i) => i.id), ['order-start:ABC-2'], 'another ticket\'s order is left alone');
});

test('The board decides where a status sits: a custom status in the In Review column (or after it) is at review; one in Done is done', () => {
  const cols = [
    { name: 'Prioritized', statusIds: ['1', '2'] },
    { name: 'In Progress', statusIds: ['3', '7'] },
    { name: 'In Review', statusIds: ['4', '9'] },
    { name: 'Done', statusIds: ['5', '6'] },
  ];
  assert.equal(boardLevel('9', cols), 2, 'a status mapped to In Review');
  assert.equal(boardLevel('6', cols), 3);
  assert.equal(boardLevel('7', cols), undefined, 'before the review column the name decides');
  assert.equal(boardLevel('42', cols), undefined, 'not on the board');
  assert.equal(boardLevel('9', undefined), undefined);
});

test('A ticket whose status the board shows under In Review is not moved to review and nothing is asked, whatever the status is called', async () => {
  const jira = new FakeJira({
    issues: { 'ABC-1': restIssue('ABC-1', { status: { id: '10204', name: 'Pending', statusCategory: { key: 'indeterminate' } } }) },
    transitions: { default: [{ id: '11', name: 'Open' }, { id: '12', name: 'Resolve' }] },
    boards: [{ id: 77, name: 'ABC Kanban', type: 'kanban' }],
    boardConfigs: { 77: { filterId: '1', statusIds: ['3', '10204', '5'], columns: [{ name: 'In Progress', statusIds: ['3'] }, { name: 'In Review', statusIds: ['10204'] }, { name: 'Done', statusIds: ['5'] }] } },
  });
  const asked: string[] = [];
  const life = new TicketLifecycle({ jira, config: () => ({ transitions: {}, autoTransitions: false }), memory: new MemoryLifecycleMemory(), transitionMemory: new MemoryTransitionMemory(), chooseTransition: async (_k, step) => (asked.push(step), undefined), notify: () => undefined, trace: () => undefined, now: () => 1000 });
  const out = await life.moveTo('ABC-1', 'review', 'run-1');
  assert.equal(out.status, 'already');
  assert.deepEqual(asked, []);
});
