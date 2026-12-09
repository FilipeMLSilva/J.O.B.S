import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JiraRawIssue, JiraTransition } from '../../jira/types.js';
import { RateLimitError } from '../../inbox/feedTypes.js';
import { DEFAULT_LIFECYCLE } from '../actions/fakes.js';
import { moveCard, undoMove } from './move.js';
import { BoardWatcher, markChanges, WATCH_BACKGROUND_MS, WATCH_FOCUSED_MS, watchJql, type BoardWatchPorts, type WatchCard } from './watch.js';

const STATUSES = [
  { id: '1', name: 'Open', category: 'new' },
  { id: '2', name: 'Prioritized', category: 'new' },
  { id: '3', name: 'In Progress', category: 'indeterminate' },
  { id: '4', name: 'Code Review', category: 'indeterminate' },
  { id: '5', name: 'Done', category: 'done' },
];
const COLUMNS = [
  { name: 'Backlog', statusIds: ['1'] },
  { name: 'Prioritized', statusIds: ['2'] },
  { name: 'In Progress', statusIds: ['3'] },
  { name: 'Code Review', statusIds: ['4'] },
  { name: 'Done', statusIds: ['5'] },
];

const raw = (key: string, statusId: string, labels: string[] = [], epic?: string): JiraRawIssue => ({
  key,
  fields: { summary: `Summary ${key}`, status: { id: statusId, name: STATUSES.find((s) => s.id === statusId)!.name }, labels, issuetype: { name: 'Story' }, ...(epic ? { parent: { key: epic, fields: { summary: 'Basket', issuetype: { name: 'Epic' } } } } : {}), updated: '2026-11-01T10:00:00.000Z' },
});

function rig(o: { issues?: () => JiraRawIssue[]; type?: string; columns?: typeof COLUMNS; backlog?: string[]; focused?: boolean } = {}) {
  let now = 1_000_000;
  const reads: string[] = [];
  const ports: BoardWatchPorts = {
    jira: {
      boards: async (p) => [{ id: p === 'ACME' ? 7 : 8, name: `${p} board`, type: o.type ?? 'kanban' }],
      boardConfig: async () => ({ filterId: '100', statusIds: (o.columns ?? COLUMNS).flatMap((c) => c.statusIds), columns: o.columns ?? COLUMNS }),
      statuses: async () => STATUSES,
      searchAll: async (q) => (reads.push(q.jql), o.issues ? o.issues() : [raw('ACME-1', '1', ['po-check']), raw('ACME-2', '2', [], 'ACME-9'), raw('ACME-3', '4')]),
      boardBacklog: async () => o.backlog ?? [],
      fields: async () => [],
      search: async () => ({ startAt: 0, maxResults: 0, total: 0, issues: [] }),
    },
    projects: () => ['ACME'],
    chosen: () => [],
    overrides: () => ({}),
    lifecycle: () => DEFAULT_LIFECYCLE,
    focused: () => o.focused ?? true,
    now: () => now,
    changed: () => undefined,
  };
  return { w: new BoardWatcher(ports), reads, tick: (ms: number) => (now += ms) };
}

test('a watched board reads as the five stages: Prioritized is Ready, Code Review is In Review, lifecycle chips on the backlog', async () => {
  const { w, reads } = rig();
  await w.pump();
  const s = w.state(7)!;
  assert.equal(s.board.name, 'ACME board', 'the project\'s main board');
  assert.deepEqual(s.snap!.map.columns.map((c) => c.stage), ['backlog', 'ready', 'progress', 'review', 'done']);
  const by = Object.fromEntries(s.snap!.cards.map((c) => [c.key, c]));
  assert.equal(by['ACME-1']!.stage, 'backlog');
  assert.equal(by['ACME-1']!.chip, 'poCheck');
  assert.equal(by['ACME-2']!.stage, 'ready');
  assert.equal(by['ACME-2']!.epicKey, 'ACME-9');
  assert.equal(by['ACME-3']!.stage, 'review');
  assert.match(reads[0]!, /^filter = 100 AND status in \(1, 2, 3, 4, 5\) AND \(statusCategory != Done OR updated >= -14d\) ORDER BY Rank ASC$/);
});

test('the watch reads one board at a time, the open one again only after a minute while focused, and waits after a 429', async () => {
  let fail = false;
  const { w, reads, tick } = rig({ issues: () => { if (fail) throw new RateLimitError('slow down', 90_000, 429); return []; } });
  w.open = 7;
  await w.pump();
  assert.equal(reads.length, 1);
  tick(5_000);
  await w.pump();
  assert.equal(reads.length, 1, 'not due yet');
  tick(WATCH_FOCUSED_MS);
  fail = true;
  await w.pump();
  assert.equal(reads.length, 2);
  assert.match(w.state(7)!.error!, /429/);
  assert.ok(w.state(7)!.snap, 'the last good read stays on screen');
  tick(WATCH_FOCUSED_MS);
  await w.pump();
  assert.equal(reads.length, 2, 'Jira asked to wait 90 s');
});

test('a Scrum board without a Backlog column takes its backlog section as Backlog', async () => {
  const { w } = rig({ type: 'scrum', columns: COLUMNS.slice(1), backlog: ['ACME-2'] });
  await w.pump();
  const snap = w.state(7)!.snap!;
  assert.equal(snap.map.virtualBacklog, true);
  const c = snap.cards.find((x) => x.key === 'ACME-2')!;
  assert.equal(c.stage, 'backlog');
  assert.equal(c.column, undefined);
});

test('what moved since the last read is marked, with the stage it came from', () => {
  const card = (key: string, stage: WatchCard['stage']): WatchCard => ({ key, title: key, project: 'ACME', status: '', statusId: '', stage, labels: [], components: [], updatedAt: 0 });
  const out = markChanges([card('A-1', 'ready')], [card('A-1', 'progress'), card('A-2', 'backlog')], 50);
  assert.deepEqual(out.map((c) => [c.key, c.changedAt, c.from]), [['A-1', 50, 'ready'], ['A-2', 50, undefined]]);
  assert.equal(markChanges(undefined, [card('A-1', 'ready')], 50)[0]!.changedAt, undefined, 'the first read marks nothing');
  const n = markChanges([], [{ ...card('N-1', 'backlog'), createdAt: 900_000 }, { ...card('N-2', 'backlog'), createdAt: 100 }], 1_000_000, 900_000);
  assert.deepEqual(n.map((c) => [c.key, c.isNew]), [['N-1', true], ['N-2', undefined]], 'New only for a ticket created since the last read, not an old one new to the board');
});

function mover(offered: JiraTransition[], o: { sprints?: { id: number; name: string }[]; pick?: number } = {}) {
  const writes: string[] = [];
  const asked: string[] = [];
  const p = {
    jira: {
      transitions: async () => offered,
      transition: async (key: string, to: { id: string } | { name: string }) => (writes.push(`transition ${key} ${'id' in to ? to.id : to.name}`), { id: '', name: '' }),
      activeSprints: async () => o.sprints ?? [],
      moveToSprint: async (id: number, keys: readonly string[]) => void writes.push(`sprint ${id} ${keys.join()}`),
      moveToBacklog: async (keys: readonly string[]) => void writes.push(`backlog ${keys.join()}`),
    },
    choose: async (text: string) => (asked.push(text), o.pick),
    runId: () => 'po-board-test',
    now: () => 1_000,
  };
  return { p, writes, asked };
}

test('a drop on a column takes the workflow transition into it; none is refused in words; Undo takes it back', async () => {
  const { w } = rig();
  await w.pump();
  const snap = w.state(7)!.snap!;
  const card = snap.cards.find((c) => c.key === 'ACME-2')!;
  const m = mover([{ id: '31', name: 'Start', to: 'In Progress' }, { id: '51', name: 'Close', to: 'Done' }]);
  const r = await moveCard(m.p, snap, card, { stage: 'progress', column: 'In Progress' });
  assert.ok(r.ok);
  assert.deepEqual(m.writes, ['transition ACME-2 31']);
  assert.equal(r.ok && r.to.stage, 'progress');
  const none = await moveCard(m.p, snap, card, { stage: 'review', column: 'Code Review' });
  assert.equal(none.ok, false);
  assert.match(none.message, /offers no way for ACME-2 into Code Review.*In Progress, Done.*Nothing was changed/);
  assert.equal(m.writes.length, 1);
  const back = mover([{ id: '11', name: 'Stop', to: 'Prioritized' }]);
  const u = await undoMove(back.p, r.ok ? r.undo : (undefined as never), { status: 'In Progress' });
  assert.ok(u.ok);
  assert.deepEqual(back.writes, ['transition ACME-2 11']);
});

test('several ways into a column: the person picks one; cancelled writes nothing', async () => {
  const { w } = rig();
  await w.pump();
  const snap = w.state(7)!.snap!;
  const card = snap.cards.find((c) => c.key === 'ACME-1')!;
  const two = [{ id: '1', name: 'Quick start', to: 'In Progress' }, { id: '2', name: 'Start', to: 'In Progress' }];
  const cancelled = mover(two);
  assert.equal((await moveCard(cancelled.p, snap, card, { stage: 'progress', column: 'In Progress' })).ok, false);
  assert.deepEqual(cancelled.writes, []);
  const picked = mover(two, { pick: 1 });
  assert.ok((await moveCard(picked.p, snap, card, { stage: 'progress', column: 'In Progress' })).ok);
  assert.deepEqual(picked.writes, ['transition ACME-1 2']);
});

test('Scrum: out of the backlog section is planned into the active sprint; onto Backlog leaves the sprint', async () => {
  const { w } = rig({ type: 'scrum', columns: COLUMNS.slice(1), backlog: ['ACME-2'] });
  await w.pump();
  const snap = w.state(7)!.snap!;
  const inBacklog = snap.cards.find((c) => c.key === 'ACME-2')!;
  const m = mover([], { sprints: [{ id: 40, name: 'Sprint 40' }] });
  const r = await moveCard(m.p, snap, inBacklog, { stage: 'ready', column: 'Prioritized' });
  assert.ok(r.ok, r.message);
  assert.deepEqual(m.writes, ['sprint 40 ACME-2'], 'already in a Prioritized status: no transition');
  const inSprint = snap.cards.find((c) => c.key === 'ACME-3')!;
  const out = mover([], { sprints: [{ id: 40, name: 'Sprint 40' }] });
  assert.ok((await moveCard(out.p, snap, inSprint, { stage: 'backlog' })).ok);
  assert.deepEqual(out.writes, ['backlog ACME-3']);
  assert.equal(watchJql({ id: 1, name: 'b', project: 'ACME', type: '' }, { filterId: '', statusIds: [] }), 'project = ACME AND (statusCategory != Done OR updated >= -14d) ORDER BY Rank ASC');
});

test('ACME: a Scrum board with a Backlog-like column still puts its backlog section in Backlog, not in Ready', async () => {
  const cols = [{ name: 'Currently blocked', statusIds: ['1'] }, { name: 'To Do', statusIds: ['2'] }, ...COLUMNS.slice(2)];
  const { w } = rig({ type: 'scrum', columns: cols, backlog: ['ACME-2'], issues: () => [raw('ACME-2', '2'), raw('ACME-5', '2')] });
  await w.pump();
  const snap = w.state(7)!.snap!;
  const by = Object.fromEntries(snap.cards.map((c) => [c.key, c]));
  assert.equal(by['ACME-2']!.stage, 'backlog', 'in the backlog section, though its status is in To Do');
  assert.equal(by['ACME-2']!.column, undefined);
  assert.equal(by['ACME-5']!.stage, 'ready', 'planned in a sprint: Ready');
});

test('a bulk drop asks which way once, and the next cards take the same way', async () => {
  const { w } = rig();
  await w.pump();
  const snap = w.state(7)!.snap!;
  const two = [{ id: '1', name: 'Quick start', to: 'In Progress' }, { id: '2', name: 'Start', to: 'In Progress' }];
  const m = mover(two, { pick: 1 });
  const memo = {};
  for (const key of ['ACME-1', 'ACME-2']) assert.ok((await moveCard(m.p, snap, snap.cards.find((c) => c.key === key)!, { stage: 'progress', column: 'In Progress' }, memo)).ok);
  assert.equal(m.asked.length, 1);
  assert.deepEqual(m.writes, ['transition ACME-1 2', 'transition ACME-2 2']);
});

test('Order by: swimlanes per epic, person, priority (Jira order) or type; what has none comes last', async () => {
  const { groupCards } = await import('./render.js');
  const card = (key: string, o: Partial<WatchCard>): WatchCard => ({ key, title: key, project: 'U', status: '', statusId: '', stage: 'ready', labels: [], components: [], updatedAt: 0, ...o });
  const cards = [card('U-1', { priority: 'Low', epicKey: 'U-9' }), card('U-2', { priority: 'Highest' }), card('U-3', {})];
  assert.deepEqual(groupCards(cards, 'priority').map((g) => g.title), ['Highest', 'Low', 'No priority']);
  assert.deepEqual(groupCards(cards, 'epic').map((g) => [g.title, g.cards.length]), [['U-9', 1], ['No epic', 2]]);
  assert.equal(groupCards(cards, 'none').length, 1);
});

test('a board added while another is being read is kept: the read in flight does not put the old list back', async () => {
  let chosen: number[] = [];
  let release: () => void = () => undefined;
  const slow = new Promise<void>((r) => (release = r));
  const { w } = rig({ issues: () => [] });
  (w as unknown as { p: BoardWatchPorts }).p.chosen = () => chosen;
  const jira = (w as unknown as { p: BoardWatchPorts }).p.jira;
  const boards = jira.boards!;
  jira.boards = async (p) => (await slow, boards(p));
  const first = w.pump();
  chosen = [7, 99];
  w.reset();
  release();
  await first;
  await w.refresh();
  assert.deepEqual(w.boards().map((s) => s.board.id), [7, 99]);
});

test('a card shows initials, never brackets ("Alan Cole (ABC)" is AC); its actions are a right-click away, and "n more" opens the rest', async () => {
  const { initials, renderWatchBoard } = await import('./render.js');
  const { demoBoards } = await import('./demo.js');
  assert.deepEqual(['Alan Cole (ABC)', 'Victor Smith (XY-100)', 'Grace'].map(initials), ['AC', 'VS', 'GR']);
  const st = demoBoards(0)[0]!;
  const many = { ...st, snap: { ...st.snap!, cards: Array.from({ length: 45 }, (_, i) => ({ ...st.snap!.cards[0]!, key: `SHOP-${100 + i}` })) } };
  const closed = renderWatchBoard({ state: many, needs: [], swim: 'none', filter: '', now: 0 });
  assert.doesNotMatch(closed, /data-data="stage:/, 'no action buttons on the cards');
  const cell = /data-data="more" data-id="([^"]+)">5 more</.exec(closed)?.[1];
  assert.ok(cell, 'five more, clickable');
  const open = renderWatchBoard({ state: many, needs: [], swim: 'none', filter: '', now: 0, expanded: new Set([cell!]) });
  assert.equal((open.match(/class="bcard /g) ?? []).length, 45);
  assert.match(open, />Show fewer</);
});

test('boards dragged into a new order keep their reads and stay in it', async () => {
  const { w } = rig({ issues: () => [] });
  (w as unknown as { p: BoardWatchPorts }).p.chosen = () => [7, 99];
  await w.refresh();
  w.reorder([99, 7]);
  assert.deepEqual(w.boards().map((s) => s.board.id), [99, 7]);
  assert.ok(w.state(7)?.snap, 'the read is kept');
});

test('the board is searched with Dev\'s syntax: fields, AND / OR / NOT, phrases; a bad query shows everything and says why', async () => {
  const { searchCards } = await import('./render.js');
  const card = (key: string, o: Partial<WatchCard>): WatchCard => ({ key, title: key, project: 'U', status: 'Open', statusId: '', stage: 'ready', labels: [], components: [], updatedAt: 0, ...o });
  const cards = [card('U-1', { title: 'Login page', issueType: 'Bug', assignee: 'Ada Lovelace' }), card('U-2', { title: 'Basket badge', issueType: 'Story', flagged: true, epicSummary: 'Basket that lasts' }), card('U-3', { title: 'Login audit', issueType: 'Task' })];
  const keys = (q: string) => searchCards(cards, q).cards.map((c) => c.key);
  assert.deepEqual(keys('type:bug'), ['U-1']);
  assert.deepEqual(keys('login AND NOT type:task'), ['U-1']);
  assert.deepEqual(keys('assignee:ada OR label:flagged'), ['U-1', 'U-2']);
  assert.deepEqual(keys('"basket that lasts"'), ['U-2']);
  assert.match(searchCards(cards, 'type:bug').note!, /^1 of 3 match/);
  assert.ok(searchCards(cards, '(login').error);
  assert.equal(searchCards(cards, '(login').cards.length, 3);
});

test('jobs.po.hiddenTypes / hiddenLabels leave those tickets off the board (Epic hidden: only the tickets themselves)', async () => {
  const epic: JiraRawIssue = { key: 'ACME-9', fields: { summary: 'Basket', status: { id: '2', name: 'Prioritized' }, labels: [], issuetype: { name: 'Epic' } } };
  const { w } = rig({ issues: () => [raw('ACME-1', '1', ['tech-debt']), raw('ACME-2', '2'), epic] });
  (w as unknown as { p: BoardWatchPorts }).p.hidden = () => ({ types: ['epic'], labels: ['Tech-Debt'] });
  await w.pump();
  assert.deepEqual(w.state(7)!.snap!.cards.filter((c) => !c.hidden).map((c) => c.key), ['ACME-2']);
  // Dev's "Show n ignored": the board says how many are hidden and draws them on request; no "first n of m" warning for them
  const { renderWatchBoard } = await import('./render.js');
  const st = w.state(7)!;
  const html = renderWatchBoard({ state: st, needs: [], swim: 'none', filter: '', now: 0 });
  assert.match(html, />Show 2 hidden</);
  assert.doesNotMatch(html, /first \d+ of/);
  assert.equal((html.match(/class="bcard /g) ?? []).length, 1);
  assert.equal((renderWatchBoard({ state: st, needs: [], swim: 'none', filter: '', now: 0, showHidden: true }).match(/class="bcard /g) ?? []).length, 3);
});

test('the board finds a kind of ticket by a plain word: story, task, defect (and bug for a defect)', async () => {
  const { searchCards } = await import('./render.js');
  const card = (key: string, issueType: string): WatchCard => ({ key, title: `Title ${key}`, project: 'U', status: 'Open', statusId: '', stage: 'ready', labels: [], components: [], updatedAt: 0, issueType });
  const cards = [card('U-1', 'Story'), card('U-2', 'Task'), card('U-3', 'Defect'), card('U-4', 'Bug')];
  const keys = (q: string) => searchCards(cards, q).cards.map((c) => c.key);
  assert.deepEqual(keys('story'), ['U-1']);
  assert.deepEqual(keys('task'), ['U-2']);
  assert.deepEqual(keys('defect'), ['U-3', 'U-4']);
  assert.deepEqual(keys('bug'), ['U-3', 'U-4']);
  assert.deepEqual(keys('story OR task'), ['U-1', 'U-2']);
});

test('jobs.tickets.ignore hides PO board cards too: !team:31415 leaves out other teams and no team, behind Show n hidden', async () => {
  const withTeam = (key: string, team: unknown): JiraRawIssue => ({ ...raw(key, '2'), fields: { ...(raw(key, '2').fields as object), customfield_11200: team } });
  const { w, reads } = rig({ issues: () => [withTeam('ACME-1', { id: 31415, name: 'Fixture Team' }), withTeam('ACME-2', { id: 40200, name: 'Falcon' }), withTeam('ACME-3', null)] });
  const p = (w as unknown as { p: BoardWatchPorts }).p;
  (p.jira as { fields: () => Promise<unknown[]> }).fields = async () => [{ id: 'customfield_11200', name: 'Team', type: 'any' }];
  p.hidden = () => ({ types: [], labels: [], ignore: ['!team:31415'] });
  await w.pump();
  assert.ok(reads.length > 0);
  assert.deepEqual(w.state(7)!.snap!.cards.filter((c) => !c.hidden).map((c) => c.key), ['ACME-1']);
  assert.deepEqual(w.state(7)!.snap!.cards.filter((c) => c.hidden).map((c) => c.key), ['ACME-2', 'ACME-3']);
});

test('A board the person is not looking at is read every 5 minutes while focused, and its columns are not asked for at each read', async () => {
  const { w, reads, tick } = rig({ issues: () => [] });
  let configs = 0;
  const p = (w as unknown as { p: BoardWatchPorts }).p;
  const real = p.jira.boardConfig!.bind(p.jira);
  p.jira.boardConfig = async (id) => (configs++, real(id));
  await w.pump();
  assert.equal(reads.length, 1);
  tick(WATCH_FOCUSED_MS);
  await w.pump();
  assert.equal(reads.length, 1, 'not open: not each minute');
  tick(WATCH_BACKGROUND_MS);
  await w.pump();
  assert.equal(reads.length, 2);
  assert.equal(configs, 1, 'the board columns were read once');
});
