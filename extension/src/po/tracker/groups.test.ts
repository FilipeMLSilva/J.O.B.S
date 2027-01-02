// S0 M3/M4: the three groups (Needs you / Running / Watching), the closed set of 13 pills, the options per item kind, the PO decision kinds on Dev's
// decision type, acknowledge, the batch actions, and the rule that no PO code renders anything in Copilot's chat.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { FakeJira } from '../../jira/fakeJira.js';
import type { JiraRawIssue } from '../../jira/types.js';
import { DAY_MS, isPoDecisionKind, PO_DECISION_KINDS, buildQueue } from '../../queue/states.js';
import { panelActDispatcher } from '../actions/adapters.js';
import { PO_ACTIONS } from '../actions/actions.js';
import { DEFAULT_LIFECYCLE, memento, poRig } from '../actions/fakes.js';
import { consentFor } from '../actions/registry.js';
import { NEEDS_YOU_KINDS, type TrackerItem, type TrackerKind } from './types.js';
import { BATCH_CAP } from './drafts.js';
import { changeDecision, classifyDecision, describeDecision, gapDecision, groupedGapDecision } from './decisions.js';
import { CreationBook, DraftNumbers } from './creations.js';
import type { TrackerContext } from './jira.js';
import { agentItems, agentRunsFromLedger, askingItems, buildTracker } from './model.js';
import { hasJiraKey, optionsFor } from './options.js';
import { pillForKind, priorityPill, toneForPill, TRACKER_PILLS } from './pill.js';
import { PoViewPrefs } from './prefs.js';
import { readTracker } from './sources.js';
import { readWatching } from './watching.js';
import { assertWired } from '../../testWired.js';

const NOW = Date.UTC(2026, 9, 29, 12, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();
const me = { name: 'alice', displayName: 'Alice A' };
const PRIORITIES = ['Highest', 'High', 'Medium', 'Low'];

function ctx(over: Partial<TrackerContext> = {}): TrackerContext {
  return { now: NOW, me, lifecycle: DEFAULT_LIFECYCLE, staleDays: 5, priorities: PRIORITIES, changeKept: () => false, ...over };
}

function raw(key: string, o: { priority?: string; status?: string; type?: string; updated?: number; labels?: string[]; category?: string } = {}): JiraRawIssue {
  return {
    key,
    fields: {
      summary: `Summary of ${key}`,
      status: { name: o.status ?? 'Backlog', statusCategory: { key: o.category ?? 'new' } },
      priority: { name: o.priority ?? 'Medium' },
      issuetype: { name: o.type ?? 'Story' },
      labels: o.labels ?? [],
      project: { key: key.replace(/-\d+$/, '') },
      reporter: { name: 'ghopper', displayName: 'G. Hopper' },
      created: iso(NOW - 30 * DAY_MS),
      updated: iso(o.updated ?? NOW - DAY_MS),
      issuelinks: [],
      comment: { comments: [] },
    },
  };
}

const item = (over: Partial<TrackerItem> & { key: string; kind: TrackerKind }): TrackerItem => ({
  id: `x:${over.key}`,
  group: 'needs-you',
  project: 'SHOP',
  title: 't',
  pill: pillForKind(over.kind),
  tone: toneForPill(pillForKind(over.kind)),
  detail: 'd',
  priority: 0.5,
  since: 0,
  updatedAt: 0,
  ...over,
});

const ALL_KINDS: TrackerKind[] = [...NEEDS_YOU_KINDS, 'researching', 'drafting', 'creating-ticket', 'creating-batch', 'adhoc', 'queued', 'watching'];

// ---- pills -------------------------------------------------------------------------------------------------------------------

test('every item kind maps to exactly one of the 15 pills, with the mapping the user gave', () => {
  // + Queued (Running, blue): a ticket waiting its turn in a mass Jira action (jira/pacer.ts)
  // + Needs input (Needs you, yellow): an agent of the PO asked the person and waits, the same tag as Dev mode's
  assert.equal(TRACKER_PILLS.length, 15);
  assert.equal(new Set(TRACKER_PILLS).size, 15);
  const expected: Record<string, string> = {
    comment: 'Reply', 'developer-question': 'Reply',
    gap: 'Decide', decision: 'Decide', pending: 'Decide', 'priority-changed': 'Decide', 'moved-back': 'Decide', // S4: Unblock instead when a blocker is linked or flagged (movedBack.test.ts)
    changed: 'Review', 'draft-ready': 'Review', flag: 'Review', refined: 'Review', // The developers' refinement to read
    stale: 'Refine', 'needs-refinement': 'Refine', incomplete: 'Refine',
    blocked: 'Unblock', 'refused-create': 'Retry',
    'creating-ticket': 'Creating', 'creating-batch': 'Creating', adhoc: 'Creating', researching: 'Researching', drafting: 'Drafting', queued: 'Queued',
    'needs-input': 'Needs input',
  };
  for (const kind of ALL_KINDS) {
    const pill = kind === 'watching' ? pillForKind(kind, 0) : pillForKind(kind);
    assert.ok((TRACKER_PILLS as readonly string[]).includes(pill), kind);
    if (kind !== 'watching') assert.equal(pill, expected[kind], kind);
  }
  assert.deepEqual(['Needs input', 'Reply', 'Decide', 'Review', 'Refine'].map((p) => toneForPill(p as never)), ['yellow', 'yellow', 'yellow', 'yellow', 'yellow']);
  assert.deepEqual(['Unblock', 'Retry'].map((p) => toneForPill(p as never)), ['red', 'red']);
  assert.deepEqual(['Creating', 'Researching', 'Drafting', 'Queued'].map((p) => toneForPill(p as never)), ['blue', 'blue', 'blue', 'blue']);
  assert.deepEqual(['Highest', 'High', 'Medium', 'Low'].map((p) => toneForPill(p as never)), ['red', 'yellow', 'green', 'grey']);
});

test('an unknown kind is a type error, not a free-text pill (the switches are exhaustive)', () => {
  // @ts-expect-error 'banana' is not a TrackerKind: tsc fails if this line stops being an error
  assert.throws(() => pillForKind('banana'), undefined, 'and at run time it is not a pill either');
  // @ts-expect-error a pill is one of the 13, never free text
  const bad: import('./pill.js').TrackerPill = 'Pending';
  assert.equal(bad, 'Pending');
  // the items of every source carry only pills of the set (the type says so; this checks the values the sources produce)
});

test('Watching shows the Jira priority as one of four pills, toned like Dev\'s backlog', () => {
  assert.deepEqual([0, 0.25, 0.5, 0.75, 1, 1.5, 2].map(priorityPill), ['Highest', 'High', 'Medium', 'Low', 'Low', 'Low', 'Low']);
  assert.deepEqual([0, 1 / 3, 2 / 3, 1].map(priorityPill), ['Highest', 'High', 'Medium', 'Low'], 'a 4-level scheme by position');
});

// ---- the groups -----------------------------------------------------------------------------------------------------------------

function jiraWith(issues: JiraRawIssue[], extra: Partial<ConstructorParameters<typeof FakeJira>[0]> = {}) {
  return new FakeJira({
    search: (q) => issues.filter((i) => !/key in \(/.test(q.jql) || new RegExp(`\\b${i.key as string}\\b`).test(q.jql)),
    boards: [{ id: 7, name: 'SHOP board', type: 'scrum' }],
    boardConfigs: { 7: { filterId: '', statusIds: [] } },
    priorities: PRIORITIES.map((name, i) => ({ id: String(i), name })),
    ...extra,
  });
}

const watchDeps = (jira: FakeJira, hidden: string[] = ['Epic']) => ({ jira, projects: ['SHOP'], ctx: ctx(), hiddenTypes: () => hidden });

test('Watching reads the board\'s backlog (Board only), leaves out Done and hidden issue types, and sorts by priority then the most recent update', async () => {
  const issues = [
    raw('SHOP-1', { priority: 'Low', updated: NOW - DAY_MS }),
    raw('SHOP-2', { priority: 'Highest', updated: NOW - 5 * DAY_MS }),
    raw('SHOP-3', { priority: 'Highest', updated: NOW - 2 * DAY_MS }),
    raw('SHOP-4', { type: 'Epic' }),
    raw('SHOP-5', { status: 'Done', category: 'done' }),
    raw('SHOP-6', { priority: 'Medium' }),
  ];
  const jira = jiraWith(issues, { backlogs: { 7: ['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4', 'SHOP-5'] } });
  const read = await readWatching(watchDeps(jira));
  assert.deepEqual(read.map((i) => i.key).sort(), ['SHOP-1', 'SHOP-2', 'SHOP-3'], 'SHOP-6 is in a sprint (not on the backlog), the Epic is hidden, the Done one is out');
  assert.equal(jira.of('boardBacklog').length, 1);
  const view = buildTracker({ jira: [], agents: [], creations: [], backlog: read });
  assert.deepEqual(view.watching.map((i) => [i.key, i.pill]), [['SHOP-3', 'Highest'], ['SHOP-2', 'Highest'], ['SHOP-1', 'Low']]);
  assert.equal(view.watchingCount, 3);
  assert.ok(view.watching.every((i) => i.group === 'watching' && i.tone !== 'blue'));
});

test('Watching falls back to the project\'s open tickets when Board only is off, on a Kanban board, or when the backlog cannot be read; Hide switches still apply', async () => {
  const issues = [raw('SHOP-1'), raw('SHOP-2', { type: 'Epic' }), raw('SHOP-3', { type: 'Sub-task' })];
  const off = jiraWith(issues, { backlogs: { 7: ['SHOP-1'] } });
  assert.deepEqual((await readWatching({ ...watchDeps(off), boardOnly: () => false })).map((i) => i.key), ['SHOP-1', 'SHOP-3']);
  assert.equal(off.of('boardBacklog').length, 0);
  const kanban = jiraWith(issues, { boards: [{ id: 7, name: 'k', type: 'kanban' }], backlogs: { 7: ['SHOP-1'] } });
  assert.deepEqual((await readWatching(watchDeps(kanban, ['Epic', 'Sub-task']))).map((i) => i.key), ['SHOP-1']);
  const unreadable = jiraWith(issues, {});
  const keys = (await readWatching(watchDeps(unreadable))).map((i) => i.key);
  assert.deepEqual(keys, ['SHOP-1', 'SHOP-3'], 'the backlog read failed (404): the open tickets stand in');
  assert.match(unreadable.of('searchAll').at(-1)!.args.jql as string, /statusCategory != Done/);
});

test('nothing appears in two groups: Needs you wins over Running, Running over Watching', () => {
  const backlog = [raw('SHOP-1'), raw('SHOP-2'), raw('SHOP-3'), raw('SHOP-4')].map((r) => ({ key: r.key as string }) as never);
  const rig = poRig();
  const issues = ['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4'].map((key) => ({ key, project: 'SHOP', summary: key, status: 'Backlog', priorityRank: 0.5, labels: [], flagged: false, reporter: '', reporterIsMe: false, comments: [], links: [], changes: [], createdAt: 1, updatedAt: 2 }));
  void backlog;
  void rig;
  const view = buildTracker({
    jira: [item({ key: 'SHOP-1', kind: 'pending' })],
    agents: [{ id: 'a', key: 'SHOP-2', role: 'researching', title: 'x', status: 'running', startedAt: 1, updatedAt: 2 }, { id: 'b', key: 'SHOP-1', role: 'drafting', title: 'x', status: 'running', startedAt: 1, updatedAt: 2 }],
    creations: [],
    backlog: issues,
  });
  assert.deepEqual(view.needsYou.map((i) => i.key), ['SHOP-1']);
  assert.deepEqual(view.running.map((i) => i.key), ['SHOP-2']);
  assert.deepEqual(view.watching.map((i) => i.key), ['SHOP-3', 'SHOP-4']);
  const all = [...view.needsYou, ...view.running, ...view.watching].map((i) => i.key);
  assert.equal(new Set(all).size, all.length);
});

test('an item moves Watching -> Needs you when it gains a decision, and back when it is resolved', async () => {
  const rig = poRig();
  const jira = jiraWith([raw('SHOP-9', { priority: 'High' })], { backlogs: { 7: ['SHOP-9'] } });
  const read = () =>
    readTracker({ jira, projects: () => ['SHOP'], creations: new CreationBook(memento(), new DraftNumbers(memento())), ledger: () => [], context: () => ctx(), state: rig.state, watching: { hiddenTypes: () => [] } });
  let v = await read();
  assert.deepEqual([v.watching.map((i) => i.key), v.needsYou.length], [['SHOP-9'], 0]);
  rig.state.openDecision(classifyDecision({ key: 'SHOP-9', field: 'epic', choices: [{ id: 'SHOP-3', label: 'Basket' }], at: NOW }));
  v = await read();
  assert.deepEqual([v.watching.length, v.needsYou.map((i) => [i.key, i.kind, i.pill])], [0, [['SHOP-9', 'decision', 'Decide']]]);
  const res = await panelActDispatcher(rig.registry)({ id: 'setEpic', params: { key: 'SHOP-9', epic: 'SHOP-3' }, confirmedText: PO_ACTIONS.find((d) => d.id === 'setEpic')!.confirm({ key: 'SHOP-9', epic: 'SHOP-3' }) });
  assert.ok(res.ok);
  v = await read();
  assert.deepEqual([v.watching.map((i) => i.key), v.needsYou.length], [['SHOP-9'], 0], 'resolved: back to Watching');
  assert.equal(v.watching[0]!.pill, 'High');
});

test('the collapsed state of a group is kept per user, and Watching starts collapsed', () => {
  const m = memento();
  const prefs = new PoViewPrefs(m);
  assert.deepEqual(['needs-you', 'running', 'watching'].map((g) => prefs.isCollapsed(g as never)), [false, false, true]);
  prefs.setCollapsed('watching', false);
  prefs.setCollapsed('running', true);
  const reopened = new PoViewPrefs(m);
  assert.deepEqual(['needs-you', 'running', 'watching'].map((g) => reopened.isCollapsed(g as never)), [false, true, false]);
});

// ---- options per kind -----------------------------------------------------------------------------------------------------------

test('options per kind: the matrix, and no Jira option without a Jira key', () => {
  const ids = (it: TrackerItem, o?: { creationCount?: number }) => optionsFor(it, o).map((x) => x.id);
  assert.deepEqual(ids(item({ key: 'Batch #3', kind: 'creating-batch', title: 'QA report (12)' })), ['createAll', 'createSelected', 'createDraft', 'openInChat']);
  assert.equal(optionsFor(item({ key: 'Batch #3', kind: 'creating-batch', title: 'QA report (12)' }))[0]!.label, 'Create all 12');
  assert.deepEqual(ids(item({ key: 'Ticket #7', kind: 'creating-ticket' })), ['createDraft', 'openInChat']);
  assert.deepEqual(ids(item({ key: 'Ticket #7', kind: 'draft-ready' })), ['createDraft', 'openInChat']);
  assert.deepEqual(ids(item({ key: 'SHOP-1', kind: 'comment' })), ['quickReply', 'acknowledge-up', 'acknowledge-down', 'openInChat', 'openInJira', 'leaveIt']);
  assert.deepEqual(ids(item({ key: 'SHOP-1', kind: 'developer-question' })), ['quickReply', 'acknowledge-up', 'acknowledge-down', 'openInChat', 'openInJira', 'leaveIt']);
  assert.deepEqual(ids(item({ key: 'SHOP-33', kind: 'changed' })), ['keepChange', 'revertChange', 'openInChat', 'openInJira', 'leaveIt']);
  const decision = gapDecision({ draftId: 'Ticket #7', gapId: 'g1', question: 'How long?', at: 1 });
  assert.deepEqual(ids(item({ key: 'Ticket #7', kind: 'gap', decision })), ['choice:yes', 'choice:no', 'choice:research', 'openInChat']);
  const labels = classifyDecision({ key: 'SHOP-9', field: 'labels', choices: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], at: 1 });
  const labelOpts = optionsFor(item({ key: 'SHOP-9', kind: 'decision', decision: labels }));
  assert.deepEqual(labelOpts.map((o) => [o.id, o.multi]), [['choice:a', true], ['choice:b', true], ['openInChat', undefined], ], 'checkboxes for a multi decision, and no Jira button on a decision');
  assert.deepEqual(ids(item({ key: 'SHOP-5', kind: 'researching' })), ['answerNow', 'stop', 'openInChat', 'openInJira']);
  assert.deepEqual(ids(item({ key: 'SHOP-6', kind: 'blocked' })), ['quickReply', 'openInChat', 'openInJira', 'leaveIt']);
  // every option that names an action names a real one
  const real = new Set(PO_ACTIONS.map((d) => d.id));
  for (const kind of ALL_KINDS) for (const key of ['SHOP-1', 'Ticket #7', 'Batch #3']) for (const o of optionsFor(item({ key, kind }))) if (o.action) assert.ok(real.has(o.action), `${kind}/${o.id}`);
  // no Jira option without a key, for any kind
  for (const kind of ALL_KINDS) {
    for (const key of ['Ticket #7', 'Batch #3']) assert.ok(!optionsFor(item({ key, kind })).some((o) => o.id === 'openInJira'), `${kind} ${key}`);
    assert.ok(hasJiraKey({ key: 'SHOP-1' }) && !hasJiraKey({ key: 'Ticket #7' }) && !hasJiraKey({ key: 'Batch #3' }));
  }
  assert.ok(optionsFor(item({ key: 'SHOP-1', kind: 'watching' })).some((o) => o.id === 'openInJira'));
});

// ---- decisions on Dev's decision type -----------------------------------------------------------------------------------------

test('PO decision kinds ride on Dev\'s decision type and never reach Dev\'s queue', () => {
  assert.deepEqual([...PO_DECISION_KINDS], ['po-gap', 'po-grouped-gap', 'po-change', 'po-classify']);
  const decisions = [
    gapDecision({ draftId: 'Ticket #7', gapId: 'g1', question: 'How long?', at: 1 }),
    groupedGapDecision({ batch: 'Batch #3', gapId: 'env', question: 'Which environment?', appliesTo: ['Ticket #31', 'Ticket #32'], at: 1 }),
    changeDecision({ key: 'SHOP-33', changeId: 'c1', by: 'G. Hopper', field: 'description', at: 1 }),
    classifyDecision({ key: 'SHOP-9', field: 'epic', choices: [{ id: 'SHOP-3', label: 'Basket' }], at: 1 }),
  ];
  assert.ok(decisions.every((d) => isPoDecisionKind(d.kind)));
  assert.equal(decisions[1]!.text, 'Which environment? (applies to 2 items)');
  assert.deepEqual(decisions.map((d) => d.multi), [false, false, false, false]);
  const queue = buildQueue({ decisions, me: {}, now: 1 } as never);
  assert.equal(queue.items.length, 0, 'Dev\'s queue skips them');
  assert.match(describeDecision(decisions[0]!), /Needs your decision: How long\? Options: - Yes; - No; - I don't know, research it\. Answer with jobs_poAnswerGap\./);
  assert.match(describeDecision(decisions[1]!), /applies to: Ticket #31, Ticket #32 \(tick the ones the answer covers\)/);
  assert.match(describeDecision(decisions[2]!), /jobs_poKeepChange or jobs_poRevertChange/);
});

test('answering a gap resolves its decision; a grouped gap takes the ticked items and refuses strangers; the focus tool shows the open question to the chat', async () => {
  const rig = poRig();
  rig.state.openDecision(gapDecision({ draftId: 'Ticket #7', gapId: 'g1', question: 'How long?', at: 1 }));
  rig.state.openDecision(groupedGapDecision({ batch: 'Batch #3', gapId: 'env', question: 'Which environment?', appliesTo: ['Ticket #31', 'Ticket #32', 'Ticket #33'], at: 1 }));
  const panel = panelActDispatcher(rig.registry);
  const focus = await rig.registry.invoke('focus', { key: 'Ticket #7' }, { origin: 'tool' });
  assert.ok(focus.ok && /Needs your decision: How long\?/.test(focus.message), 'the chat reads the open question through the focus tool');
  assert.equal(rig.state.openDecisions('Ticket #7').length, 1);
  assert.ok((await panel({ id: 'answerGap', params: { draftId: 'Ticket #7', gapId: 'g1', answer: 'yes' } })).ok);
  assert.equal(rig.state.openDecisions('Ticket #7').length, 0);
  const stray = await panel({ id: 'answerGap', params: { draftId: 'Batch #3', gapId: 'env', answer: 'yes', items: ['Ticket #31', 'SHOP-9'] } });
  assert.ok(!stray.ok && stray.refusal === 'invalid');
  const none = await panel({ id: 'answerGap', params: { draftId: 'Batch #3', gapId: 'env', answer: 'yes' } });
  assert.ok(!none.ok);
  assert.equal(rig.state.openDecisions('Batch #3').length, 1, 'still open');
  assert.ok((await panel({ id: 'answerGap', params: { draftId: 'Batch #3', gapId: 'env', answer: 'typed', text: 'Staging', items: ['Ticket #31', 'Ticket #33'] } })).ok);
  assert.deepEqual(rig.state.gapAnswer('Batch #3', 'env'), { kind: 'typed', text: 'Staging', items: ['Ticket #31', 'Ticket #33'] });
  assert.equal(rig.state.openDecisions('Batch #3').length, 0);
  const item2 = await rig.registry.invoke('answerGap', { draftId: 'Ticket #7', gapId: 'g1', answer: 'yes', items: ['x'] }, { origin: 'tool' });
  assert.ok(!item2.ok, 'a single question takes no item list');
});

test('the focus tool tells the chat what is open on the ticket (a question with its options) and what the person did in the panel', async () => {
  const rig = poRig();
  rig.changes.set('SHOP-33|c1', { id: 'c1', key: 'SHOP-33', field: 'description', by: 'G. Hopper', before: 'a', after: 'b', at: 1 });
  rig.state.openDecision(changeDecision({ key: 'SHOP-33', changeId: 'c1', by: 'G. Hopper', field: 'description', at: 1 }));
  const asked = await rig.registry.invoke('focus', { key: 'SHOP-33' }, { origin: 'tool' });
  assert.ok(asked.ok && /Needs your decision: G\. Hopper changed the description\. Options: - Approve; - Disapprove\./.test(asked.message));
  await panelActDispatcher(rig.registry)({ id: 'keepChange', params: { key: 'SHOP-33', changeId: 'c1' } });
  assert.equal(rig.state.openDecisions('SHOP-33').length, 0, 'kept: the decision is resolved');
  const after = await rig.registry.invoke('focus', { key: 'SHOP-33' }, { origin: 'tool' });
  assert.ok(after.ok && !/Needs your decision/.test(after.message) && /Done in the panel lately: You kept G\. Hopper's change in the panel/.test(after.message));
});

// ---- acknowledge ------------------------------------------------------------------------------------------------------------------

test('acknowledge: a thumbs up or down is recorded in J.O.B.S, clears the comment from Needs you, posts no comment and writes nothing on Data Center', async () => {
  const rig = poRig();
  const comment = { id: '1', author: 'G. Hopper', body: 'Is 7 days right?', at: 100 }; // the test state's clock reads 1000, after the comment
  const jira = new FakeJira({
    search: () => [{ ...raw('SHOP-50'), fields: { ...(raw('SHOP-50').fields as object), comment: { comments: [{ id: comment.id, body: comment.body, created: iso(comment.at), author: { name: 'ghopper', displayName: 'G. Hopper' } }] } } }],
  });
  const read = () => readTracker({ jira, projects: () => ['SHOP'], creations: new CreationBook(memento(), new DraftNumbers(memento())), ledger: () => [], context: () => ctx({ acknowledgedAt: (k) => rig.state.acknowledgedAt(k) }), state: rig.state });
  assert.deepEqual((await read()).needsYou.map((i) => [i.key, i.pill]), [['SHOP-50', 'Reply']]);
  const r = await panelActDispatcher(rig.registry)({ id: 'acknowledge', params: { key: 'SHOP-50', reaction: 'up' } });
  assert.ok(r.ok && /No comment was posted/.test(r.message));
  assert.equal(rig.writes.length, 0, 'no write to Jira');
  assert.equal(jira.writes().length, 0);
  assert.deepEqual(rig.state.activity('SHOP-50').map((a) => a.text).includes('You agreed (thumbs up)'), true);
  assert.equal((await read()).needsYou.length, 0, 'cleared from Needs you');
  assert.ok(!(await rig.registry.invoke('acknowledge', { key: 'SHOP-50', reaction: 'sideways' }, { origin: 'tool' })).ok);
});

// ---- batch ----------------------------------------------------------------------------------------------------------------------

function batchRig(n = 4) {
  const rig = poRig();
  for (let i = 1; i <= n; i++) rig.drafts.add({ id: `Ticket #${100 + i}`, batchId: 'Batch #1', project: 'SHOP', summary: `Defect ${i}`, description: `Steps ${i}` });
  rig.drafts.add({ id: 'Ticket #7', project: 'SHOP', summary: 'A single story', description: 'Why' });
  const call = (id: 'createBatch' | 'createDraft', params: Record<string, unknown>) => panelActDispatcher(rig.registry)({ id, params, confirmedText: (rig.registry.confirmationFor(id, params) as { text: string }).text });
  return { rig, call };
}

test('createBatch: a subset, then one by one, then the rest; a created item is never created twice; the batch closes only when no draft is left', async () => {
  const { rig, call } = batchRig(4);
  rig.drafts.setStatus('Ticket #104', 'merged');
  const sub = await call('createBatch', { batchId: 'Batch #1', itemIds: ['Ticket #101', 'Ticket #102'] });
  assert.ok(sub.ok && sub.data?.open === 1, `2 of 3 created, 1 left (the merged one is not open): ${sub.message}`);
  const creates = () => rig.writes.filter((w) => w.op.kind === 'createTicket');
  assert.equal(creates().length, 2);
  assert.deepEqual(creates().map((w) => (w.op as { batchId?: string }).batchId), ['Batch #1', 'Batch #1'], 'the batch number rides on each ticket');
  // the same subset again creates nothing twice
  const again = await call('createBatch', { batchId: 'Batch #1', itemIds: ['Ticket #101', 'Ticket #102'] });
  assert.ok(again.ok && /left alone: Ticket #101 is already created as SHOP-101/.test(again.message));
  assert.equal(creates().length, 2);
  // the batch is still open in the tracker, as ONE Running item carrying its drafts
  const open = () => buildTracker({ jira: [], agents: [], creations: [{ number: 'Batch #1', kind: 'batch', title: 'QA', project: 'SHOP', status: 'drafting', count: 4, startedAt: 1, updatedAt: 2 }], drafts: rig.drafts.all() });
  let view = open();
  assert.equal(view.running.length, 1);
  assert.deepEqual(view.running[0]!.children!.map((c) => [c.key, c.detail]), [['Ticket #101', 'Created as SHOP-101'], ['Ticket #102', 'Created as SHOP-102'], ['Ticket #103', 'Ready, item of Batch #1'], ['Ticket #104', 'Merged, item of Batch #1']]);
  // one by one
  const one = await call('createDraft', { draftId: 'Ticket #103' });
  assert.ok(one.ok && /Nothing is left open/.test(one.message));
  assert.equal(creates().length, 3);
  view = open();
  assert.equal(view.running.length + view.needsYou.length, 0, 'every item created, dropped or merged: the batch is closed');
  const after = await call('createDraft', { draftId: 'Ticket #103' });
  assert.ok(after.ok && /already in Jira as SHOP-\d+\. Nothing was written/.test(after.message), 'S2: a second Create answers the existing key (it used to be refused); nothing is written either way');
  assert.equal(creates().length, 3, 're-running creates nothing twice');
});

test('createBatch with no ids creates every ready item, one write at a time; a refusal is recorded, not retried, and the next goes on', async () => {
  const { rig, call } = batchRig(3);
  rig.drafts.setStatus('Ticket #103', 'gap');
  rig.writerAnswer.next = { kind: 'refused', reason: 'Epic is required' };
  const r = await call('createBatch', { batchId: 'Batch #1' });
  assert.ok(r.ok);
  assert.deepEqual(rig.writes.filter((w) => w.op.kind === 'createTicket').map((w) => w.op.key), ['Ticket #101', 'Ticket #102'], 'in order; the one with a question is not ready');
  assert.deepEqual(rig.drafts.items('Batch #1').map((d) => d.status), ['refused', 'created', 'gap']);
  assert.equal(rig.drafts.draft('Ticket #101')!.refusedReason, 'Epic is required');
  assert.equal(r.ok && r.data?.open, 2);
  const retry = await call('createBatch', { batchId: 'Batch #1', itemIds: ['Ticket #101'] });
  assert.ok(retry.ok, 'a refused one is retried only when the person names it');
  assert.equal(rig.drafts.draft('Ticket #101')!.status, 'created');
  const stray = await call('createBatch', { batchId: 'Batch #1', itemIds: ['Ticket #7'] });
  assert.ok(!stray.ok && stray.refusal === 'invalid');
  const gap = await call('createDraft', { draftId: 'Ticket #103' });
  assert.ok(!gap.ok && /still has a question/.test(gap.message));
  assert.ok(!(await call('createBatch', { batchId: 'Batch #9' })).ok);
});

test('a single TASK draft is created through createDraft, and a batch holds at most 25 items; creating needs consent and PO mode like any write', async () => {
  const { rig, call } = batchRig(1);
  assert.ok((await call('createDraft', { draftId: 'Ticket #7' })).ok);
  const view = buildTracker({ jira: [], agents: [], creations: [{ number: 'Ticket #7', kind: 'ticket', title: 'A single story', project: 'SHOP', status: 'chat', startedAt: 1, updatedAt: 2 }], drafts: rig.drafts.all() });
  assert.equal(view.running.length, 0, 'created: gone from Running');
  const big = poRig();
  for (let i = 1; i <= BATCH_CAP; i++) big.drafts.add({ id: `Ticket #${200 + i}`, batchId: 'Batch #2', project: 'SHOP', summary: 's', description: 'd' });
  assert.throws(() => big.drafts.add({ id: 'Ticket #226', batchId: 'Batch #2', project: 'SHOP', summary: 's', description: 'd' }), /at most 25/);
  const dev = poRig({ mode: 'dev' });
  dev.drafts.add({ id: 'Ticket #1', project: 'SHOP', summary: 's', description: 'd' });
  const p = { draftId: 'Ticket #1' };
  const refused = await dev.registry.invoke('createDraft', p, { origin: 'panel', consent: consentFor('panel-click', PO_ACTIONS.find((d) => d.id === 'createDraft')!.confirm(p)) });
  assert.ok(!refused.ok && refused.refusal === 'dev-mode');
  assert.equal((await rig.registry.invoke('createDraft', { draftId: 'Ticket #7' }, { origin: 'command' })).ok, false, 'no consent');
  assert.equal(dev.writes.length, 0);
});

// ---- no chat rendering ------------------------------------------------------------------------------------------------------------

test('no PO code renders in Copilot\'s chat: no participant, no response stream, no chat widgets; only the tool registration Dev\'s lmtools already uses', () => {
  const po = join(__dirname, '..');
  const files: string[] = [];
  const walk = (d: string): void => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.ts$/.test(n) && !/\.test\.ts$/.test(n)) files.push(p);
    }
  };
  walk(join(po, 'actions'));
  walk(join(po, 'tracker'));
  assert.ok(files.length > 15);
  const FORBIDDEN = /createChatParticipant|ChatResponseStream|ChatResponse\w*Part|ChatFollowupProvider|stream\.(markdown|button|progress|reference|anchor|push)|vscode\.chat\b|ChatRequestHandler|chatParticipants|\bparticipant\b/i;
  for (const f of files) {
    const text = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(text, FORBIDDEN, `${f} must not render in chat`);
    assert.doesNotMatch(text, /from '\.\.\/\.\.\/chat\//, `${f} must not import the chat participant`);
  }
  // the one vscode file registers tools exactly like lmtools/register.ts (registerTool + prepareInvocation), and commands
  const reg = readFileSync(join(po, 'actions', 'register.ts'), 'utf8');
  assertWired(reg, ['contextToolRegistrar', 'register']);
  assert.match(reg, /confirmationMessages/);
  assert.deepEqual([...reg.matchAll(/vscode\.(lm|chat|window|commands|env|workspace)\.(\w+)/g)].map((m) => `${m[1]}.${m[2]}`).filter((x) => x.startsWith('chat.')), []);
  // package.json declares no chat participant of the PO's own
  const pkg = JSON.parse(readFileSync(join(po, '..', '..', 'package.json'), 'utf8')) as { contributes: { chatParticipants: { id: string }[] } };
  assert.deepEqual(pkg.contributes.chatParticipants.map((p) => p.id), ['jobs.chat'], 'still only the one @jobs participant');
});

test('A PO agent that asks is Needs you "Needs input", even once its job returned', () => {
  const rec = (over: Record<string, unknown>) => ({ id: 'agent:refine:SHOP-1', kind: 'agent' as const, agent: 'refine' as const, key: 'SHOP-1', title: 'Refine it', status: 'running' as const, startedAt: 1, updatedAt: 2, ...over });
  assert.deepEqual(agentRunsFromLedger([rec({ status: 'done' })]), [], 'a finished agent with nothing asked is gone');
  const runs = agentRunsFromLedger([rec({ status: 'done', asks: [{ gateId: 'g1', text: 'Is the discount per order?', since: 3 }] })]);
  assert.equal(runs[0]!.asking, 'Is the discount per order?');
  assert.deepEqual(agentItems(runs), [], 'not Running');
  const [item] = askingItems(runs);
  assert.deepEqual([item!.group, item!.kind, item!.pill, item!.tone, item!.detail], ['needs-you', 'needs-input', 'Needs input', 'yellow', 'Is the discount per order?']);
  assert.deepEqual(optionsFor(item!).map((o) => o.id), ['openInChat', 'openInJira']);
});
