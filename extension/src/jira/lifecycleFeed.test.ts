// The poll and the pipeline meet the lifecycle: only YOUR open PRs that link YOUR ticket become offers, a merged PR becomes one decision,
// a Jira that is not set up (or down) changes nothing and breaks nothing, and the pipeline's PR approval carries the ticket move.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryTransitionMemory } from '../viewers/transitions.js';
import { FakeJira, restIssue } from './fakeJira.js';
import { MemoryLifecycleMemory, TicketLifecycle, type MergeCommentAsk } from './lifecycle.js';
import { LifecycleFeed, parsePrItem, publishLifecycle, shortRepo, type OpenPr } from './lifecycleFeed.js';

const ask: MergeCommentAsk = { ask: async () => ({ ok: true, text: 'The retry work is finished. Customers will see fewer errors.' }) };

function rig(opts: { status?: string; assignee?: string | null; url?: string; auto?: boolean; sha?: string | Error } = {}) {
  const jira = new FakeJira({
    url: opts.url ?? 'https://jira.example.test',
    me: { name: 'alice', displayName: 'Alice A' },
    transitions: { default: [{ id: '11', name: 'In Progress' }, { id: '21', name: 'In Review' }, { id: '31', name: 'Done' }] },
    issues: { 'ABC-1': restIssue('ABC-1', { status: { name: opts.status ?? 'In Progress' }, summary: 'Add retries', description: '## Acceptance Criteria\n- retries three times', assignee: opts.assignee === null ? null : { name: opts.assignee ?? 'alice' } }) },
  });
  const toasts: string[] = [];
  const traces: string[] = [];
  const life = new TicketLifecycle({
    jira,
    config: () => ({ transitions: {}, autoTransitions: opts.auto ?? false }),
    memory: new MemoryLifecycleMemory(),
    transitionMemory: new MemoryTransitionMemory(),
    chooseTransition: async () => undefined,
    commentAsk: ask,
    notify: (t) => void toasts.push(t),
    trace: (l) => void traces.push(l),
  });
  const feed = new LifecycleFeed({
    life,
    jira,
    mergeSha: async () => {
      if (opts.sha instanceof Error) throw opts.sha;
      return opts.sha ?? 'sha-1';
    },
    trace: (l) => void traces.push(l),
    runId: () => 'run-feed',
  });
  return { jira, life, feed, toasts, traces };
}

const open = (over: Partial<OpenPr> = {}): OpenPr => ({ key: 'ghe.example.test/acme/widget-api#7', repo: 'ghe.example.test/acme/widget-api', number: 7, title: 'Add retries', url: 'https://ghe.example.test/acme/widget-api/pull/7', headRef: 'feature/ABC-1-retries', mine: true, ready: true, ...over });
const merged = (over: Record<string, string> = {}) => ({ kind: 'pr' as const, item: 'ghe.example.test/acme/widget-api#7', type: 'merged', title: '[ABC-1] - Add retries', url: 'https://ghe.example.test/acme/widget-api/pull/7', ...over });

test('item and repo parsing', () => {
  assert.deepEqual(parsePrItem('ghe.example.test/acme/widget-api#12'), { repo: 'ghe.example.test/acme/widget-api', number: 12 });
  assert.equal(parsePrItem('no number'), undefined);
  assert.equal(shortRepo('ghe.example.test/acme/widget-api'), 'acme/widget-api');
  assert.equal(shortRepo('acme/widget-api'), 'acme/widget-api');
});

test('your open PR that links your ticket becomes ONE offer, however many polls see it; nothing is written', async () => {
  const r = rig();
  await r.feed.onView([open()]);
  await r.feed.onView([open()]);
  assert.equal(r.life.items().length, 1);
  assert.equal(r.life.items()[0]!.pr, 'acme/widget-api#7');
  assert.equal(r.jira.writes().length, 0);
  // ON PURPOSE: 3, not 2. The second poll does not weigh the PR again, but it reads the waiting order's status once, to clear it
  // when Jira got there by another way (`settle`).
  assert.equal(r.jira.of('issue').length, 3, 'the second poll only checks whether the order is done (isMine + status, then one status read)');
});

test('someone else\'s PR, a PR with no key, a ticket that is not yours are left alone; a ready PR J.O.B.S opened is ordered like any other', async () => {
  const other = rig();
  await other.feed.onView([open({ mine: false })]);
  await other.feed.onView([open({ headRef: 'main', title: 'No ticket here', number: 8, key: 'h/acme/widget-api#8' })]);
  assert.equal(other.life.items().length, 0);
  const notMine = rig({ assignee: 'bob' });
  await notMine.feed.onView([open()]);
  assert.equal(notMine.life.items().length, 0);
  const unassigned = rig({ assignee: null });
  await unassigned.feed.onView([open()]);
  assert.equal(unassigned.life.items().length, 0);
  const ours = rig();
  await ours.life.pullRequestOpenedByJobs('ABC-1', { repo: 'acme/widget-api', number: 7, title: 't' }, 'r');
  ours.jira.status.clear();
  await ours.feed.onView([open()]);
  assert.equal(ours.life.items().length, 1, 'J.O.B.S opened it as a draft: now that it is ready, the move is ordered');
});

test('a merged PR of yours becomes one "Done + note" decision, with the merge commit in its key; nothing is written yet', async () => {
  const r = rig({ status: 'In Review' });
  await r.feed.onEvents([merged()]);
  await r.feed.onEvents([merged()]);
  const items = r.life.items();
  assert.equal(items.length, 1);
  assert.equal(items[0]!.mergeKey, 'acme/widget-api#7@sha-1');
  assert.equal(items[0]!.comment, 'The retry work is finished. Customers will see fewer errors.');
  assert.equal(r.jira.writes().length, 0);
  await r.life.accept(items[0]!.id, 'run-x');
  assert.equal(r.jira.of('transition').length, 1);
});

test('only merged PR events are used; a ticket event, a closed PR, or a merged PR with no key in its title is ignored', async () => {
  const r = rig({ status: 'In Review' });
  await r.feed.onEvents([merged({ type: 'closed' }), { ...merged(), kind: 'ticket' }, merged({ title: 'No key' })]);
  assert.equal(r.life.items().length, 0);
});

test('the merge commit cannot be read: the decision is still made (keyed by "merged"), once', async () => {
  const r = rig({ status: 'In Review', sha: new Error('HTTP 404') });
  await r.feed.onEvents([merged()]);
  await r.feed.onEvents([merged()]);
  assert.equal(r.life.items().length, 1);
  assert.equal(r.life.items()[0]!.mergeKey, 'acme/widget-api#7@merged');
});

test('with autoTransitions a merged PR is Done at once with the note, and a toast says so', async () => {
  const r = rig({ status: 'In Review', auto: true });
  await r.feed.onEvents([merged()]);
  assert.equal(r.jira.of('transition').length, 1);
  assert.match(r.toasts[0]!, /ABC-1 marked Done and commented/);
});

test('Jira not set up: the poll does nothing at all (no Jira call, no trace noise); Jira down: traced, never thrown', async () => {
  const off = rig({ url: '' });
  await off.feed.onView([open()]);
  await off.feed.onEvents([merged()]);
  assert.equal(off.jira.calls.length, 0);
  assert.deepEqual(off.traces, []);
  const down = new FakeJira({ me: { name: 'alice', displayName: 'A' }, fail: { issue: new Error('HTTP 503') } });
  const traces: string[] = [];
  const life = new TicketLifecycle({ jira: down, config: () => ({ transitions: {}, autoTransitions: false }), memory: new MemoryLifecycleMemory(), transitionMemory: new MemoryTransitionMemory(), chooseTransition: async () => undefined, notify: () => undefined, trace: () => undefined });
  const feed = new LifecycleFeed({ life, jira: down, mergeSha: async () => undefined, trace: (l) => void traces.push(l) });
  await feed.onView([open()]);
  await feed.onEvents([merged()]);
  assert.ok(traces.some((t) => /could not tell whose ABC-1 is: HTTP 503/.test(t)));
  // A failed look is tried again at the next poll (not remembered as weighed).
  await feed.onView([open()]);
  assert.ok(down.of('issue').length >= 2);
});

// ---- the pipeline's PR delivery ------------------------------------------------------------------------------------------------

test('publish adapter: no approval sentence when Jira is not set up; the sentence names the ticket; opening a draft moves nothing yet', async () => {
  const off = rig({ url: '' });
  assert.equal(publishLifecycle(off.life, off.jira, () => undefined).approvalLine('ABC-1'), undefined);
  assert.equal(await publishLifecycle(off.life, off.jira, () => undefined).opened('ABC-1', { repo: 'acme/widget-api', url: 'https://x/pull/7', title: 't' }), undefined);

  const on = rig({ status: 'In Progress' });
  const adapter = publishLifecycle(on.life, on.jira, () => undefined, () => 'run-pub');
  assert.match(adapter.approvalLine('ABC-1')!, /opens as a draft[\s\S]*ABC-1 moves to In Review in Jira/);
  const note = await adapter.opened('ABC-1', { repo: 'ghe.example.test/acme/widget-api', url: 'https://ghe.example.test/acme/widget-api/pull/7', title: 'Add retries' });
  assert.equal(note, 'ABC-1 moves to In Review once acme/widget-api#7 is green and ready for review.');
  assert.equal(on.jira.of('transition').length, 0, 'nothing moved at opening');
  assert.ok(on.life.openedByJobs('acme/widget-api#7'));
  // A URL that is not a pull request URL is not guessed at.
  assert.equal(await adapter.opened('ABC-1', { repo: 'a/b', url: 'https://x/y', title: 't' }), undefined);
});

test('publish adapter never throws, and a Jira that refuses writes changes nothing at opening (no write is made then)', async () => {
  const jira = new FakeJira({ transitions: { default: [{ id: '21', name: 'In Review' }] }, issues: { 'ABC-1': restIssue('ABC-1') }, fail: { transition: new Error('HTTP 400') } });
  const life = new TicketLifecycle({ jira, config: () => ({ transitions: {}, autoTransitions: false }), memory: new MemoryLifecycleMemory(), transitionMemory: new MemoryTransitionMemory(), chooseTransition: async () => undefined, notify: () => undefined, trace: () => undefined });
  const note = await publishLifecycle(life, jira, () => undefined).opened('ABC-1', { repo: 'a/b', url: 'https://x/a/b/pull/3', title: 't' });
  assert.match(note!, /green and ready for review/);
  assert.equal(jira.of('transition').length, 0);
});

test('The feed weighs a pull request for "Move to In Review" only when it is said to be ready (the Inbox snapshot cannot tell a draft)', async () => {
  const r = rig();
  await r.feed.onView([open({ ready: undefined }), open({ ready: false, number: 8, key: 'ghe.example.test/acme/widget-api#8' })]);
  assert.equal(r.life.items().length, 0);
  await r.feed.onView([open()]);
  assert.equal(r.life.items().length, 1);
});

test('Not now holds across polls at the same head; the next commit brings the offer back', async () => {
  const r = rig();
  await r.feed.onView([open({ headSha: 'h1' })]);
  assert.equal(r.life.items().length, 1);
  r.life.decline(r.life.items()[0]!.id);
  await r.feed.onView([open({ headSha: 'h1' })]);
  assert.equal(r.life.items().length, 0, 'same head: not asked again');
  await r.feed.onView([open({ headSha: 'h2' })]);
  assert.equal(r.life.items().length, 1, 'a new commit: asked again');
  assert.equal(r.life.items()[0]!.head, 'h2');
});

// ---- a Jira ticket that belongs to an ITSM ticket is the ITSM lifecycle's ----------------------------------------------------

test('B4: a merged PR of a ticket an ITSM ticket owns goes to the ITSM lifecycle (with the merge commit) and makes NO "Move to Done" decision and no Jira write', async () => {
  const r = rig({ status: 'In Review' });
  const seen: { key: string; pr: Record<string, unknown> }[] = [];
  const feed = new LifecycleFeed({ life: r.life, jira: r.jira, mergeSha: async () => 'sha-9', trace: () => undefined, runId: () => 'run-feed', itsm: () => ({ milestone: async () => undefined, merged: async (key, pr) => (seen.push({ key, pr: pr as unknown as Record<string, unknown> }), true) }) });
  await feed.onEvents([merged()]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.key, 'ABC-1');
  assert.equal(seen[0]!.pr.sha, 'sha-9');
  assert.equal(seen[0]!.pr.number, 7);
  assert.equal(seen[0]!.pr.repo, 'acme/widget-api');
  assert.equal(r.life.items().length, 0, 'no Done decision: the What-and-Why approval replaces it');
  assert.equal(r.jira.writes().length, 0);
});

test('B4: a ticket the ITSM lifecycle does not own still gets the Jira "Done + note" decision (the hook answers false)', async () => {
  const r = rig({ status: 'In Review' });
  const feed = new LifecycleFeed({ life: r.life, jira: r.jira, mergeSha: async () => 'sha-9', trace: () => undefined, runId: () => 'run-feed', itsm: () => ({ milestone: async () => undefined, merged: async () => false }) });
  await feed.onEvents([merged()]);
  assert.equal(r.life.items().length, 1);
});

test('B4: the pipeline tells the ITSM lifecycle at "fix ready" (after the push) and at "PR opened"; a hook that throws changes nothing about the delivery', async () => {
  const r = rig({ status: 'In Progress' });
  const calls: string[] = [];
  const hooks = { milestone: async (key: string, kind: string, pr?: Record<string, unknown>) => void calls.push(`${key}:${kind}:${pr?.branch ?? pr?.url ?? ''}`), merged: async () => false };
  const adapter = publishLifecycle(r.life, r.jira, () => undefined, () => 'run-pub', () => hooks as never);
  await adapter.pushed!('ABC-1', 'feature/ABC-1-retries');
  const note = await adapter.opened('ABC-1', { repo: 'ghe.example.test/acme/widget-api', url: 'https://ghe.example.test/acme/widget-api/pull/7', title: 'Add retries' });
  assert.match(note ?? '', /moves to In Review once/);
  assert.deepEqual(calls, ['ABC-1:fix-ready:feature/ABC-1-retries', 'ABC-1:pr-opened:https://ghe.example.test/acme/widget-api/pull/7']);
  const boom = publishLifecycle(r.life, r.jira, () => undefined, () => 'run-pub', () => ({ milestone: async () => { throw new Error('the cockpit is closing'); }, merged: async () => false }));
  await boom.pushed!('ABC-1', 'b');
  assert.match((await boom.opened('ABC-1', { repo: 'a/b', url: 'https://x/pull/2', title: 't' })) ?? '', /moves to In Review once/);
});
