// The Board's model: column mapping (labels and statuses modes), the ONE Backlog-ready query shared with the Overview, drafts as cards, swimlanes and filters.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JiraRawIssue, JiraSearchQuery } from '../../jira/types.js';
import { DEFAULT_PO_LIFECYCLE } from '../actions/lifecycleConfig.js';
import type { BatchDraft, PoLifecycleConfig } from '../actions/types.js';
import { readProjectCounts } from '../cockpit/counts.js';
import { assigneesOf, buildBoard, columnOfIssue, draftCards, layoutBoard, normaliseBoardIssue, openJql, readBoard, readyJql, type BoardCard } from './model.js';

const LC = DEFAULT_PO_LIFECYCLE;
const STAT: PoLifecycleConfig = { mode: 'statuses', refineByDevs: 'Refine by Devs', poCheck: 'PO Check', backlogReady: 'Backlog Ready' };

const raw = (key: string, o: { labels?: string[]; status?: string; assignee?: string; parent?: { key: string; summary?: string }; components?: string[]; updated?: string } = {}): JiraRawIssue => ({
  key,
  fields: {
    summary: `Title of ${key}`,
    status: { name: o.status ?? 'To Do', statusCategory: { key: 'new' } },
    labels: o.labels ?? [],
    components: (o.components ?? []).map((name) => ({ name })),
    ...(o.assignee ? { assignee: { displayName: o.assignee } } : {}),
    ...(o.parent ? { parent: { key: o.parent.key, fields: { summary: o.parent.summary, issuetype: { name: 'Epic' } } } } : {}),
    updated: o.updated ?? '2026-11-01T10:00:00.000Z',
  },
});

/** A fake Jira that answers by the JQL it is given: the queries are the contract. */
function fakeJira(byJql: (jql: string) => JiraRawIssue[] | undefined) {
  const asked: JiraSearchQuery[] = [];
  const jira = {
    search: async (q: JiraSearchQuery) => {
      asked.push(q);
      const issues = byJql(q.jql) ?? [];
      return { startAt: 0, maxResults: q.maxResults ?? 50, total: issues.length, issues: q.maxResults === 0 ? [] : issues };
    },
    fields: async (): Promise<{ id: string; name: string; custom: boolean }[]> => [],
  };
  return { asked, jira };
}

// No PO check stage by default; the refine tag is the Refine by Devs column, the Ready label/status is Ready, anything else is Refined
test('the three Jira columns: refine-by-devs = Refine by Devs, backlog-ready (or a Ready status) = Ready, anything else = Refined; the tag wins', () => {
  const col = (labels: string[], status = 'To Do', lc: PoLifecycleConfig = LC) => columnOfIssue({ labels, status }, lc);
  assert.equal(col([]), 'readyForCheck');
  assert.equal(col(['x']), 'readyForCheck');
  assert.equal(col(['refine-by-devs']), 'refining');
  assert.equal(col(['po-check']), 'readyForCheck', 'no PO check label is set: po-check is an ordinary label');
  assert.equal(col(['backlog-ready']), 'backlogReady');
  assert.equal(col(['refine-by-devs', 'backlog-ready']), 'refining', 'the tag wins over ready');
  assert.equal(col(['BACKLOG-READY']), 'backlogReady', 'label case does not matter');
  assert.equal(col([], 'Prioritized', { ...LC, readyStatuses: ['prioritized'] }), 'backlogReady', "the board's Ready column is Ready");
  // statuses mode: the status decides, the labels do not
  assert.equal(col(['backlog-ready'], 'To Do', STAT), 'readyForCheck');
  assert.equal(col([], 'PO Check', STAT), 'readyForCheck');
  assert.equal(col([], 'Refine by Devs', STAT), 'refining');
  assert.equal(col([], 'Backlog Ready', STAT), 'backlogReady');
});

test('Refine by Devs carries the tag as a flag; no tag = Refined (no flag); the lifecycle labels are not shown as chips', () => {
  const read = { project: 'SHOP', at: 1, totals: { open: 3, ready: 0 }, issues: [raw('SHOP-1', { labels: ['refine-by-devs', 'qa'] }), raw('SHOP-2'), raw('SHOP-3', { labels: ['backlog-ready', 'refine-by-devs'] })].map((r) => normaliseBoardIssue(r)) };
  const b = buildBoard({ project: 'SHOP', read, drafts: [], lifecycle: LC });
  const by = Object.fromEntries(b.cards.map((c) => [c.key, c]));
  assert.equal(by['SHOP-1']!.column, 'refining');
  assert.equal(by['SHOP-1']!.tagged, true);
  assert.deepEqual(by['SHOP-1']!.labels, ['qa'], 'Refine by Devs is the pill, not a chip');
  assert.equal(by['SHOP-2']!.column, 'readyForCheck');
  assert.equal(by['SHOP-2']!.tagged, undefined);
  assert.equal(by['SHOP-3']!.column, 'refining', 'the tag wins');
  assert.deepEqual(by['SHOP-3']!.labels, [], 'neither lifecycle label is a chip');
});

test('the Backlog-ready column and the Overview Ready tile read ONE query and show the same number', async () => {
  for (const lc of [LC, STAT]) {
    const ready = readyJql('SHOP', lc)!;
    const f = fakeJira((jql) => (jql === ready ? [raw('SHOP-7'), raw('SHOP-8'), raw('SHOP-9')] : jql === openJql('SHOP', lc) ? [raw('SHOP-1')] : []));
    const overview = await readProjectCounts({ jira: f.jira, projects: ['SHOP'], lifecycle: lc, now: () => 1 });
    const board = await readBoard({ jira: f.jira, project: 'SHOP', lifecycle: lc, now: () => 1 });
    const model = buildBoard({ project: 'SHOP', read: board, drafts: [], lifecycle: lc });
    assert.equal(overview.counts.SHOP!.ready, 3);
    assert.equal(model.counts.backlogReady, overview.counts.SHOP!.ready, `${lc.mode}: same number`);
    assert.ok(f.asked.some((q) => q.jql === ready && q.maxResults === 0), 'the Overview asked the shared query');
    assert.ok(f.asked.some((q) => q.jql === ready && q.maxResults! > 0), 'the Board asked the very same query');
  }
});

test('the column count is Jira\'s total, not the length of a list that was cut', async () => {
  const jira = {
    search: async (q: JiraSearchQuery) => (q.jql === readyJql('SHOP', LC) ? { startAt: 0, maxResults: 200, total: 340, issues: [raw('SHOP-1')] } : { startAt: 0, maxResults: 200, total: 0, issues: [] }),
  };
  const board = await readBoard({ jira, project: 'SHOP', lifecycle: LC, now: () => 1 });
  const m = buildBoard({ project: 'SHOP', read: board, drafts: [], lifecycle: LC });
  assert.equal(m.counts.backlogReady, 340);
  assert.equal(m.truncated, true);
});

test('the project is read alone: both queries name only that project, and a bad key asks nothing', async () => {
  const f = fakeJira(() => []);
  await readBoard({ jira: f.jira, project: 'SHOP', lifecycle: LC, now: () => 1 });
  assert.ok(f.asked.length >= 2);
  for (const q of f.asked) assert.match(q.jql, /^project = SHOP AND /);
  const g = fakeJira(() => []);
  const bad = await readBoard({ jira: g.jira, project: 'shop; DROP', lifecycle: LC, now: () => 1 });
  assert.equal(g.asked.length, 0);
  assert.match(bad.problem ?? '', /not a valid project key/);
});

test('Refining and Ready for PO check are backlog tickets outside sprints, not started', () => {
  const j = openJql('SHOP', LC)!;
  assert.match(j, /statusCategory = "To Do"/);
  assert.match(j, /sprint is EMPTY/);
  assert.match(j, /labels != "backlog-ready"/);
});

test('a read that fails comes back as a sentence, the drafts still show', async () => {
  const jira = {
    search: async (): Promise<never> => {
      throw new Error('timeout');
    },
    fields: async () => [],
  };
  const read = await readBoard({ jira, project: 'SHOP', lifecycle: LC, now: () => 5 });
  assert.match(read.problem ?? '', /Jira could not be read for SHOP: timeout/);
  const d: BatchDraft = { id: 'Ticket #1', project: 'SHOP', summary: 'A draft', description: '', status: 'gap', gaps: ['Why'], updatedAt: 1 };
  const m = buildBoard({ project: 'SHOP', read, drafts: [d], lifecycle: LC });
  assert.equal(m.cards.length, 1);
  assert.equal(m.problem, read.problem);
});

test('drafts: incomplete ones are Drafts (with their gaps), complete ones are PO check "Draft ready", an agent at work keeps it in Drafts; created, dropped, merged and other projects are not cards', () => {
  const base = { description: '', updatedAt: 1 };
  const ds: BatchDraft[] = [
    { ...base, id: 'Ticket #1', project: 'SHOP', summary: 'Gap one', status: 'gap', gaps: ['Why', 'Where'] },
    { ...base, id: 'Ticket #2', project: 'SHOP', summary: 'Done one', status: 'ready' },
    { ...base, id: 'Ticket #3', project: 'SHOP', summary: 'Agent one', status: 'ready' },
    { ...base, id: 'Ticket #4', project: 'SHOP', summary: 'Created', status: 'created' },
    { ...base, id: 'Ticket #5', project: 'SHOP', summary: 'Dropped', status: 'dropped' },
    { ...base, id: 'Ticket #6', project: 'SHOP', summary: 'Merged', status: 'merged' },
    { ...base, id: 'Ticket #7', project: 'BILL', summary: 'Other project', status: 'ready' },
    { ...base, id: 'Ticket #8', project: 'SHOP', summary: 'Refused', status: 'refused', refusedReason: 'Jira said no' },
  ];
  const cards = draftCards(ds, 'SHOP', new Set(['Ticket #3']));
  const by = Object.fromEntries(cards.map((c) => [c.key, c]));
  assert.deepEqual(cards.map((c) => c.key).sort(), ['Ticket #1', 'Ticket #2', 'Ticket #3', 'Ticket #8']);
  assert.equal(by['Ticket #1']!.column, 'drafts');
  assert.equal(by['Ticket #1']!.gaps, 2);
  assert.equal(by['Ticket #2']!.column, 'poCheck');
  assert.equal(by['Ticket #2']!.draftReady, true);
  assert.equal(by['Ticket #3']!.column, 'drafts');
  assert.equal(by['Ticket #3']!.agentDrafting, true);
  assert.equal(by['Ticket #8']!.refused, 'Jira said no');
  assert.ok(cards.every((c) => c.local));
});

test('moved-back tickets carry the stage they came from', () => {
  const read = { project: 'SHOP', at: 1, totals: { open: 1, ready: 0 }, issues: [normaliseBoardIssue(raw('SHOP-1'))] };
  const m = buildBoard({ project: 'SHOP', read, drafts: [], lifecycle: LC, movedBack: new Map([['SHOP-1', 'Backlog ready']]) });
  assert.equal(m.cards[0]!.movedBackFrom, 'Backlog ready');
});

test('epics: the Epic Link field or a parent epic names the lane; epic names are read in one more small query', async () => {
  const f = fakeJira((jql) =>
    jql === openJql('SHOP', LC)
      ? [{ key: 'SHOP-1', fields: { summary: 'A', status: { name: 'To Do' }, labels: [], customfield_10014: 'SHOP-9' } }, raw('SHOP-2', { parent: { key: 'SHOP-8', summary: 'Returns' } })]
      : /^key in/.test(jql)
        ? [{ key: 'SHOP-9', fields: { summary: 'Guest checkout' } }]
        : [],
  );
  f.jira.fields = async () => [{ id: 'customfield_10014', name: 'Epic Link', custom: true }];
  const read = await readBoard({ jira: f.jira, project: 'SHOP', lifecycle: LC, now: () => 1 });
  const by = Object.fromEntries(read.issues.map((i) => [i.key, i]));
  assert.equal(by['SHOP-1']!.epicKey, 'SHOP-9');
  assert.equal(by['SHOP-1']!.epicSummary, 'Guest checkout');
  assert.equal(by['SHOP-2']!.epicKey, 'SHOP-8');
  assert.equal(by['SHOP-2']!.epicSummary, 'Returns');
  assert.equal(f.asked.filter((q) => /^key in/.test(q.jql)).length, 1, 'ONE query for the names');
});

const card = (key: string, o: Partial<BoardCard> = {}): BoardCard => ({ key, title: `T ${key}`, project: 'SHOP', column: 'refining', labels: [], components: [], ...o });

test('swimlanes: by epic ("SHOP-9 · Guest checkout", "No epic" last), by assignee ("Unassigned" last), or one lane; empty lanes are not drawn; the count says tickets', () => {
  const cards = [
    card('SHOP-1', { epic: { key: 'SHOP-9', summary: 'Guest checkout' }, assignee: 'Ana' }),
    card('SHOP-2', { epic: { key: 'SHOP-9', summary: 'Guest checkout' }, column: 'backlogReady' }),
    card('SHOP-3', { epic: { key: 'SHOP-4', summary: 'Alpha' }, assignee: 'Ben' }),
    card('SHOP-5', {}),
  ];
  const byEpic = layoutBoard(cards, 'epic');
  assert.deepEqual(byEpic.map((l) => l.title), ['SHOP-9 · Guest checkout', 'SHOP-4 · Alpha', 'No epic'], 'the busiest lane first, "No epic" last');
  assert.equal(byEpic[0]!.sub, '2 tickets');
  assert.equal(byEpic[1]!.sub, '1 ticket');
  assert.equal(byEpic[0]!.columns.backlogReady.length, 1);
  assert.deepEqual(layoutBoard(cards, 'assignee').map((l) => l.title), ['Ana', 'Ben', 'Unassigned']);
  // a local draft under the epic knows only its key: the lane takes the name from a ticket that knows it, whatever comes first
  const mixed = layoutBoard([card('Ticket #1', { epic: { key: 'SHOP-9' }, updatedAt: 9 }), card('SHOP-1', { epic: { key: 'SHOP-9', summary: 'Guest checkout' }, updatedAt: 1 })], 'epic');
  assert.deepEqual(mixed.map((l) => l.title), ['SHOP-9 · Guest checkout']);
  const one = layoutBoard(cards, 'none');
  assert.equal(one.length, 1);
  assert.equal(one[0]!.total, 4);
  assert.deepEqual(layoutBoard([], 'epic'), []);
});

test('filters: text (key, title, assignee), labels, components, and the assignee filter; they combine', () => {
  const cards = [
    card('SHOP-1', { title: 'Guest basket', labels: ['qa'], components: ['Checkout'], assignee: 'Ana Silva' }),
    card('SHOP-2', { title: 'Invoice', labels: ['qa', 'x'], components: ['Billing'] }),
    card('SHOP-3', { title: 'Basket empties', labels: ['x'], components: ['Checkout'], assignee: 'Ben' }),
  ];
  const keys = (f: Parameters<typeof layoutBoard>[2]) => layoutBoard(cards, 'none', f).flatMap((l) => Object.values(l.columns).flat().map((c) => c.key)).sort();
  assert.deepEqual(keys({}), ['SHOP-1', 'SHOP-2', 'SHOP-3']);
  assert.deepEqual(keys({ text: 'basket' }), ['SHOP-1', 'SHOP-3']);
  assert.deepEqual(keys({ text: 'ana' }), ['SHOP-1']);
  assert.deepEqual(keys({ text: 'shop-2' }), ['SHOP-2']);
  assert.deepEqual(keys({ labels: ['qa'] }), ['SHOP-1', 'SHOP-2']);
  assert.deepEqual(keys({ labels: ['qa', 'x'] }), ['SHOP-2'], 'every chosen label');
  assert.deepEqual(keys({ components: ['checkout'] }), ['SHOP-1', 'SHOP-3']);
  assert.deepEqual(keys({ assignee: 'Ben' }), ['SHOP-3']);
  assert.deepEqual(keys({ assignee: 'none' }), ['SHOP-2']);
  assert.deepEqual(keys({ text: 'basket', components: ['Checkout'], assignee: 'Ben' }), ['SHOP-3']);
  assert.deepEqual(assigneesOf(cards), ['Ana Silva', 'Ben']);
});
