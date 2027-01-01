// The Dev queue's right-click menu and its actions on several rows (rowMenu.ts), with the pane's own button list (focus.ts focusActionsOf).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TicketStory } from '../acceptance/story.js';
import { buildQueue, type PrInput, type QueueItem, type TicketInput } from '../queue/states.js';
import type { PrRow } from '../viewers/types.js';
import { buildFocus, focusActionsOf, hasStoppableRun, PANE_ONLY_ACTS, renderFocus, type FocusInput, type FocusModel } from './focus.js';
import type { WorkRecord } from './ledger.js';
import type { MergeView } from './mergeControl.js';
import { renderFocusRegion, renderQueue, type CockpitViewState } from './render.js';
import { BULK_ACTS, bulkSummary, commonActions, drawnRowIds, heard, hearOne, keepVisible, LAUNCH_ACTS, launchActionOf, launchAll, launchConfirm, launchSummary, menuActionsOf, nextSelection, renderRowMenu, renderSetMenu, runBulk, saidOutcome } from './rowMenu.js';
import { startViewOf } from './startControl.js';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const ME = 'alice-dev';
const REPO = 'ghe.example.test/acme/widget-api';
const items = (over: { prs?: PrInput[]; tickets?: TicketInput[]; runs?: Parameters<typeof buildQueue>[0]['runs'] }): QueueItem[] => buildQueue({ now: NOW, me: { github: ME, jira: ME }, ...over }).items;
const ticket = (over: Partial<TicketInput> = {}): TicketInput => ({ key: 'ABC-1', summary: 'Do a thing', status: 'To Do', assignee: null, reporter: 'rita', created: new Date(NOW - 86_400_000).toISOString(), ...over });
const pr = (over: Partial<PrInput> = {}): PrInput => ({ repo: REPO, number: 7, title: 'Add retries', author: 'bob-dev', createdAt: new Date(NOW - 86_400_000).toISOString(), draft: false, ci: 'passing', review: 'pending', merge: 'clean', ...over });
const prRow = (over: Partial<PrRow> = {}): PrRow =>
  ({ key: 'k', repo: REPO, number: 7, title: 'Add retries', author: 'bob-dev', url: 'https://ghe.example.test/acme/widget-api/pull/7', ageDays: 1, headSha: 'a', headRef: 'feat', draft: false, ci: 'passing', failingChecks: [], review: 'pending', pendingReviewers: [], merge: 'clean', mine: false, reviewRequested: true, needsAttention: false, attention: [], changed: [], ...over }) as PrRow;
const story = (key = 'ABC-1'): TicketStory =>
  ({
    key,
    summary: 'Do a thing',
    type: 'Story',
    status: 'To Do',
    reporter: 'rita',
    assignee: null,
    description: 'Line one',
    url: `https://jira.example.test/browse/${key}`,
    criteria: { key, empty: false, source: 'field', tag: { label: 'Field: Acceptance Criteria', trust: 'ticket' }, confidence: 1, confidenceLevel: 'high', headline: '1 criterion', rows: [{ id: 'c1', text: 'It retries', questions: [] }], generalQuestions: [], looked: [], actions: { propose: true, needsConfirmation: false } },
    beforeYouStart: [{ id: 'h1', kind: 'related-pr', level: 'attention', size: 'large', text: 'A PR already names this ticket', action: 'open-pr', ref: { repo: REPO, number: 7 } }],
  }) as unknown as TicketStory;
const record: WorkRecord = { id: 'run:ABC-1', kind: 'run', title: 'Do a thing', key: 'ABC-1', status: 'running', startedAt: NOW - 1000, updatedAt: NOW };
const mergeView: MergeView = { id: `${REPO}#7`, checks: [{ id: 'ci', ok: true, text: 'ci ok' }], canMerge: true, phase: 'idle', headSha: 'f'.repeat(40) };
const focus = (item: QueueItem, over: Partial<FocusInput> = {}): FocusModel => buildFocus({ item, now: NOW, ...over });

const backlog = (key: string): FocusModel => focus(items({ tickets: [ticket({ key })] })[0]!, { story: story(key), start: startViewOf('assign') });
const fixtures = (): Record<string, FocusModel> => {
  const [t] = items({ tickets: [ticket()] });
  const [p] = items({ prs: [pr()] });
  const [adhoc] = items({ runs: [{ id: 'adhoc-1', title: 'x', status: 'running', adhoc: true, chat: 'Ad-Hoc #1' }] });
  return {
    'story-first ticket': backlog('ABC-1'),
    'story-first ticket, double-checked': focus(t!, { story: story(), start: startViewOf('assign'), doubleCheck: { key: 'ABC-1', storyHash: 'h', at: NOW, findings: [{ text: 'cap?' }], preview: { areas: [], files: [], untestable: [] }, testPlan: [], summary: { label: '1 open question', weight: 'large', tone: 'warn' }, startAnyway: true, questionsComment: 'q' } as never }),
    'ticket with a run': focus(t!, { story: story(), start: startViewOf('started'), record }),
    'pull request to review': focus(p!, { pr: prRow() }),
    'pull request ready to merge': focus(p!, { pr: prRow(), merge: mergeView }),
    'ad-hoc work': focus(adhoc!),
  };
};

/** Every action button the pane draws: act and data, as the page would post them. */
// A decision card's answers are options (radio or check inputs with the act they post), its links buttons
const paneButtons = (html: string): Set<string> =>
  new Set([
    ...[...html.matchAll(/<button\b[^>]*\bdata-act="([^"]+)"[^>]*>/g)]
      .filter((m) => !PANE_ONLY_ACTS.has(m[1]!))
      .map((m) => `${m[1]}|${/\bdata-data="([^"]*)"/.exec(m[0])?.[1] ?? ''}`),
    ...[...html.matchAll(/<input\b[^>]*\bclass="dpick"[^>]*\bdata-opt-act="([^"]+)"[^>]*>/g)]
      .filter((m) => !PANE_ONLY_ACTS.has(m[1]!))
      .map((m) => `${m[1]}|${/\bdata-opt-data="([^"]*)"/.exec(m[0])?.[1] ?? ''}`),
  ]);
const listed = (acts: readonly { id: string; data?: string }[]): Set<string> => new Set(acts.map((a) => `${a.id}|${(a.data ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;')}`));

test('one row: the menu offers exactly the buttons its Focus pane draws (one source of truth), then the universal ones', () => {
  for (const [name, m] of Object.entries(fixtures())) {
    assert.deepEqual([...listed(focusActionsOf(m))].sort(), [...paneButtons(renderFocus(m))].sort(), `${name}: the pane's buttons and focusActionsOf agree`);
    const menu = menuActionsOf(m);
    for (const a of focusActionsOf(m)) assert.ok(menu.some((x) => x.id === a.id && x.data === a.data), `${name}: ${a.id} is in the menu`);
    // the menu's entries carry the same attributes the pane's buttons do, so the page posts the same message
    const html = renderRowMenu(m);
    for (const b of paneButtons(renderFocus(m))) assert.ok(paneButtons(html).has(b), `${name}: ${b} is drawn in the menu`);
  }
});

test('one row: the Start control, Merge and the story-first header keep their own messages; Open in chat and Copy key are added where they exist', () => {
  const f = fixtures();
  const t = f['story-first ticket']!;
  const start = menuActionsOf(t).find((a) => a.id === 'start-click');
  assert.equal(start?.key, 'start-click:assign');
  assert.match(renderRowMenu(t), /data-act="start-click" data-phase="assign"[^>]*><span class="wm-l">Assign to me<\/span>/);
  // the story-first header hides Open in chat; the menu still offers it, and the key to copy
  assert.ok(!focusActionsOf(t).some((a) => a.id === 'chat-open'));
  assert.ok(menuActionsOf(t).some((a) => a.id === 'chat-open'));
  assert.match(renderRowMenu(t), /data-act="copy-key" data-data="ABC-1"/);
  assert.match(renderRowMenu(f['pull request ready to merge']!), /data-act="merge" data-id="[^"]+#7" data-sha="f{40}"/);
  // typed text stays in the pane: the verdict, the plan, a gate's other answer are never menu entries
  for (const a of ['pr-approve', 'pr-request-changes', 'plan-approve', 'gate-other', 'done-publish']) assert.ok(PANE_ONLY_ACTS.has(a));
  assert.doesNotMatch(renderRowMenu(f['pull request to review']!), /data-act="copy-key"/, 'a pull request has no Jira key to copy');
});

test('several rows: only the actions all of them offer, the bulk ones counted ("Assign to me (3)"), the rest named as one at a time', () => {
  const three = [backlog('ABC-1'), backlog('ABC-2'), backlog('ABC-3')];
  const c = commonActions(three);
  assert.deepEqual(c.bulk.map((a) => a.key), ['start-click:assign', 'open-jira', 'double-check', 'copy-key']);
  assert.equal(c.bulk[0]!.label, 'Assign to me (3)');
  assert.equal(c.bulk.find((a) => a.key === 'open-jira')!.label, 'Open in Jira (3)');
  for (const k of ['flag-ticket', 'refine-dev', 'chat-open', 'propose-criteria']) assert.ok(c.single.some((a) => a.key === k), `${k} is single-item`);
  assert.ok(!c.bulk.some((a) => a.key === 'flag-ticket'), 'Flag asks first in Jira: it never runs on several');
  // a pull request and a ticket share no bulk action
  const mixed = commonActions([backlog('ABC-1'), fixtures()['pull request to review']!]);
  assert.deepEqual(mixed.bulk, []);
  assert.ok(mixed.single.some((a) => a.key === 'chat-open'));
  const menu = renderSetMenu(2, mixed);
  assert.match(menu, /Nothing applies to all 2 at once\. Open in chat: one at a time\./);
  assert.match(renderSetMenu(3, c), /data-bulk="start-click:assign"[^>]*><span class="wm-l">Assign to me \(3\)<\/span>/);
  assert.doesNotMatch(renderSetMenu(3, c), /data-act=/, 'a selection entry is a bulk run, never one row\'s message');
  // an action disabled on one of them is not offered for all
  const busy = { ...backlog('ABC-4'), start: { ...startViewOf('assigning') } };
  assert.ok(!commonActions([backlog('ABC-1'), busy]).bulk.some((a) => a.key.startsWith('start-click')));
});

test('several rows: what asks first, is final, or starts an agent per item is never bulk; an ITSM ticket is not assigned in bulk', () => {
  for (const k of ['flag-ticket', 'attach-pr', 'post-questions', 'promote-adhoc', 'adhoc-close', 'merge', 'group-merge', 'done-open', 'revert-letgo', 'let-go', 'life-accept', 'pr-ready', 'start-click:start', 'start-click:takeover', 'start-click:continue', 'chat-open', 'ticket-takeover', 'branch-takeover', 'itsm-assign', 'itsm-resolve', 'mark-refined-all']) {
    assert.equal(BULK_ACTS[k], undefined, `${k} stays single-item`);
  }
  const itsm = (n: string): FocusModel => ({ ...backlog('ABC-1'), key: n, itsm: { number: n, bare: false, activity: [], actions: [] } });
  const c = commonActions([itsm('INC0000001'), itsm('INC0000002')]);
  assert.ok(!c.bulk.some((a) => a.key === 'start-click:assign'));
  assert.ok(c.single.some((a) => a.key === 'start-click:assign'));
});

test('selection: a plain click picks one, Ctrl/Cmd-click toggles, Shift-click adds the run from the anchor, in drawn order', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(nextSelection({ ids: ['a', 'c'], anchor: 'c' }, 'd', 'only', order), { ids: ['d'], anchor: 'd' });
  assert.deepEqual(nextSelection({ ids: ['d'], anchor: 'd' }, 'b', 'toggle', order), { ids: ['b', 'd'], anchor: 'b' });
  assert.deepEqual(nextSelection({ ids: ['b', 'd'], anchor: 'b' }, 'd', 'toggle', order), { ids: ['b'], anchor: 'd' });
  assert.deepEqual(nextSelection({ ids: ['a'], anchor: 'd' }, 'b', 'range', order), { ids: ['a', 'b', 'c', 'd'], anchor: 'd' }, 'the run joins what was picked; the anchor stays');
  assert.deepEqual(nextSelection({ ids: [] }, 'c', 'range', order), { ids: ['c'], anchor: 'c' }, 'no anchor: Shift-click picks only it');
  assert.deepEqual(nextSelection({ ids: ['e'], anchor: 'gone' }, 'b', 'range', order), { ids: ['b'], anchor: 'b' }, 'an anchor no longer drawn starts again');
});

test('selection: a refresh or a filter keeps only the rows still drawn; an open group is followed by its pull requests', () => {
  assert.deepEqual(keepVisible(['a', 'x', 'c'], ['a', 'b', 'c']), ['a', 'c']);
  const sections = [{ items: [{ id: 'T-1', kind: 'ticket' }, { id: 'group:T-2', kind: 'prgroup', children: [{ id: 'r#1' }, { id: 'r#2' }] }, { id: 'group:T-3', kind: 'prgroup', children: [{ id: 'r#3' }] }] }, { items: [{ id: 'T-4', kind: 'ticket' }] }];
  assert.deepEqual(drawnRowIds(sections, new Set(['group:T-2'])), ['T-1', 'group:T-2', 'r#1', 'r#2', 'group:T-3', 'T-4']);
});

test('bulk run: one item at a time, never two at once; a failure is named with its reason and the rest still run', async () => {
  let running = 0;
  let most = 0;
  const seen: string[] = [];
  const out = await runBulk(['ABC-1', 'ABC-2', 'ABC-3'], (k) => k, async (k) => {
    running++;
    most = Math.max(most, running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    seen.push(k);
    if (k === 'ABC-2') throw new Error('Jira said 403.');
    return k === 'ABC-3' ? saidOutcome('ABC-3 could not be marked refined: locked') : saidOutcome('ABC-1 is yours.');
  });
  assert.equal(most, 1);
  assert.deepEqual(seen, ['ABC-1', 'ABC-2', 'ABC-3']);
  assert.equal(bulkSummary('start-click:assign', out), 'Assigned 1 of 3. Not done: ABC-2 (Jira said 403); ABC-3 (ABC-3 could not be marked refined: locked).');
  assert.equal(bulkSummary('start-click:assign', out.filter((o) => o.ok)), 'Assigned 1 of 1.');
  assert.deepEqual(saidOutcome(undefined), { ok: true });
  assert.equal(saidOutcome('Failed: boom').ok, false);
});

test('render: the selected rows are all marked; the Focus pane says "N selected" with the shared actions and the list of items', () => {
  const q = buildQueue({ now: NOW, me: { github: ME, jira: ME }, tickets: [ticket({ key: 'ABC-1' }), ticket({ key: 'ABC-2' }), ticket({ key: 'ABC-3' })] });
  const ids = q.items.map((i) => i.id);
  const base: CockpitViewState = { queue: q, filter: 'all', query: '', showIgnored: false, top: { sidecar: 'up', autonomous: false, unread: 0, version: '0' }, now: NOW };
  const html = renderQueue({ ...base, selected: ids[0], picked: [ids[0]!, ids[2]!] });
  assert.match(html, /<div class="list" data-rows="dev">/);
  assert.equal((html.match(/class="row [^"]* sel[ "]/g) ?? []).length, 2);
  assert.equal((renderQueue({ ...base, selected: ids[1] }).match(/aria-selected="true"/g) ?? []).length, 1, 'one selection is as before');
  const three = [backlog('ABC-1'), backlog('ABC-2'), backlog('ABC-3')];
  const pane = renderFocusRegion({ ...base, set: { items: q.items.map((i) => ({ id: i.id, name: i.key, title: i.title, state: i.state, tone: i.tone })), common: commonActions(three), note: 'Assigned 3 of 3.', mac: true } });
  assert.match(pane, /<h2 class="ft">3 selected<\/h2>/);
  assert.match(pane, /<button type="button" class="act" data-bulk="start-click:assign"[^>]*>Assign to me \(3\)<\/button>/);
  assert.match(pane, /One at a time \(open the item\): [^<]*Flag/);
  assert.match(pane, /role="status">Assigned 3 of 3\.<\/p>/);
  assert.equal((pane.match(/class="setpick" data-act="select"/g) ?? []).length, 3);
  assert.match(pane, /Cmd-click adds or takes a row/);
});

test('page: on a Dev queue row Ctrl-click and Shift-click extend the selection, a right-click asks for its menu, Esc clears a selection', async () => {
  const vm = await import('node:vm');
  const { SCRIPT } = await import('./render.js');
  type Ev = Record<string, unknown>;
  const listeners: [string, (e: Ev) => void][] = [];
  const posted: Record<string, unknown>[] = [];
  const list = { closest: () => null };
  const el = (attrs: Record<string, string>, sel: (s: string) => unknown) => ({ disabled: false, classList: { contains: () => false }, getAttribute: (a: string) => attrs[a] ?? null, closest: sel, matches: () => false, getBoundingClientRect: () => ({ left: 0, top: 0 }) });
  const row: ReturnType<typeof el> = el({ 'data-act': 'select', 'data-id': 'ABC-1' }, (s) => (s === '[data-act]' || s === '.row' ? row : s === '[data-rows="dev"]' ? list : null));
  const bulk: ReturnType<typeof el> = el({ 'data-bulk': 'open-jira' }, (s) => (s === '[data-bulk]' ? bulk : null));
  let selected = 2;
  const document = {
    body: { classList: { toggle: () => undefined, add: () => undefined, remove: () => undefined } },
    activeElement: null,
    addEventListener: (t: string, h: (e: Ev) => void) => listeners.push([t, h]),
    querySelector: (s: string) => (s === '#cmd' ? { addEventListener: () => undefined } : null),
    querySelectorAll: (s: string) => (s === '[data-rows="dev"] .row.sel' ? Array.from({ length: selected }) : []),
    getElementById: () => null,
  };
  const ctx = vm.createContext({
    document,
    window: { innerWidth: 1600, addEventListener: () => undefined },
    matchMedia: () => ({ matches: true }),
    acquireVsCodeApi: () => ({ postMessage: (m: Record<string, unknown>) => posted.push(m) }),
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    setInterval: () => 0,
    requestAnimationFrame: () => 0,
  });
  vm.runInContext(SCRIPT, ctx);
  const fire = (type: string, e: Ev) => {
    for (const [t, h] of listeners) if (t === type) h({ preventDefault: () => undefined, stopPropagation: () => undefined, defaultPrevented: false, ...e });
  };
  const last = (): unknown => JSON.parse(JSON.stringify(posted[posted.length - 1]));
  fire('click', { target: row, ctrlKey: true });
  assert.deepEqual(last(), { type: 'select-more', id: 'ABC-1', how: 'toggle' });
  fire('click', { target: row, shiftKey: true });
  assert.deepEqual(last(), { type: 'select-more', id: 'ABC-1', how: 'range' });
  fire('click', { target: row });
  assert.deepEqual(last(), { type: 'select', id: 'ABC-1' });
  fire('contextmenu', { target: row, clientX: 40, clientY: 50 });
  assert.deepEqual(last(), { type: 'row-menu', id: 'ABC-1', x: 40, y: 50, seq: 1 });
  fire('click', { target: bulk });
  assert.deepEqual(last(), { type: 'bulk', act: 'open-jira' });
  fire('keydown', { key: 'Escape', target: { tagName: 'DIV' } });
  assert.deepEqual(last(), { type: 'select-clear' });
  selected = 1;
  posted.length = 0;
  fire('keydown', { key: 'Escape', target: { tagName: 'DIV' } });
  assert.deepEqual(posted, [], 'one selected row: Esc does nothing new');
});

// ---- Start (N) / Review (N): each item's own launch, all at once, after one confirmation ------------------------------------

const ready = (key: string, phase: 'start' | 'continue' = 'start'): FocusModel => focus(items({ tickets: [ticket({ key, assignee: ME })] })[0]!, { story: story(key), start: startViewOf(phase) });
const toReview = (n: number): FocusModel => focus(items({ prs: [pr({ number: n })] })[0]!, { pr: prRow({ number: n }) });

test('Start (N) and Review (N) are offered only when every selected item has that action, enabled; never through the one-after-another runner', () => {
  const three = commonActions([ready('ABC-1'), ready('ABC-2'), ready('ABC-3')]);
  const start = three.bulk.find((a) => a.key === 'launch:start');
  assert.equal(start?.label, 'Start (3)');
  assert.equal(three.bulk[0]!.key, 'launch:start', 'the launch comes first');
  assert.ok(!three.single.some((a) => a.key === 'start-click:start'), 'Start is no longer named as one at a time');
  assert.equal(commonActions([ready('ABC-1', 'continue'), ready('ABC-2', 'continue')]).bulk[0]!.label, 'Continue (2)');
  assert.equal(commonActions([ready('ABC-1', 'continue'), ready('ABC-2')]).bulk[0]!.label, 'Start (2)', 'a mix of Start and Continue is Start');
  // one of them is not startable (not assigned yet, or a click in flight): no Start (N)
  assert.ok(!commonActions([ready('ABC-1'), backlog('ABC-2')]).bulk.some((a) => a.key === 'launch:start'));
  assert.ok(!commonActions([ready('ABC-1'), { ...ready('ABC-2'), start: startViewOf('starting') }]).bulk.some((a) => a.key === 'launch:start'));
  // an ITSM ticket starts through its consent card: never in bulk
  assert.equal(launchActionOf({ ...ready('ABC-1'), itsm: { number: 'INC0000001', bare: false, activity: [], actions: [] } }, 'start'), undefined);
  const reviews = commonActions([toReview(7), toReview(8)]);
  assert.equal(reviews.bulk.find((a) => a.key === 'launch:review')?.label, 'Review (2)');
  assert.ok(!reviews.single.some((a) => a.key === 'pr-review'));
  assert.ok(!commonActions([toReview(7), ready('ABC-1')]).bulk.some((a) => a.key.startsWith('launch:')), 'a pull request and a ticket share no launch');
  for (const k of Object.keys(LAUNCH_ACTS)) assert.equal(BULK_ACTS[k], undefined, `${k} is a launch, not a sequential bulk action`);
  assert.match(renderSetMenu(3, three), /data-bulk="launch:start"[^>]*><span class="wm-l">Start \(3\)<\/span>/);
  assert.match(renderSetMenu(3, three), /Start: all at once, after one confirmation/);
});

test('the one confirmation lists every item with its estimate and sums them; one without an estimate is named; the yes covers the launch only', () => {
  const c = launchConfirm('start', 'Start', [{ name: 'ABC-1', title: 'Do a thing', usd: 0.38 }, { name: 'ABC-2', title: 'Another', usd: 1.2 }, { name: 'ABC-3', title: 'New kind' }], 477.78);
  assert.equal(c.title, 'J.O.B.S: Start 3 at once?');
  assert.equal(c.yes, 'Start all');
  assert.match(c.detail, /ABC-1 · Do a thing · Estimate \$0\.38\nABC-2 · Another · Estimate \$1\.20\nABC-3 · New kind · no estimate yet/);
  assert.match(c.detail, /Estimated total: \$1\.58 for 2 of 3 \(no estimate yet for ABC-3\) · 0% of the \$477\.78 left\./);
  assert.match(c.detail, /its own pipeline run in its own Dev chat/);
  assert.match(c.detail, /still asks its own questions .* inside its own chat/);
  assert.match(launchConfirm('start', 'Start', [{ name: 'ABC-1', title: 'x' }]).detail, /Estimated total: none yet/);
  const r = launchConfirm('review', 'Review', [{ name: 'PR acme/api#7', title: 'Add retries', usd: 0.5 }, { name: 'PR acme/api#8', title: 'Fix', usd: 0.5 }]);
  assert.equal(r.yes, 'Review all');
  assert.match(r.detail, /nothing is posted without you/);
  assert.match(r.detail, /Estimated total: \$1\.00\./);
});

test('launch: every item starts at once, none waits for another; a failed launch (thrown or refused) is that item\'s only', async () => {
  const begun: string[] = [];
  const release: (() => void)[] = [];
  const run = launchAll(['ABC-1', 'ABC-2', 'ABC-3', 'ABC-4'], (k) => k, (k) => {
    begun.push(k);
    if (k === 'ABC-3') throw new Error('Jira said 403.');
    return new Promise((r) => release.push(() => r(k === 'ABC-2' ? { ok: false, reason: 'the Dev chat did not open' } : { ok: true })));
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(begun, ['ABC-1', 'ABC-2', 'ABC-3', 'ABC-4'], 'all four began before any finished');
  release.reverse().forEach((f) => f()); // they finish in any order
  const out = await run;
  assert.deepEqual(out.map((o) => [o.name, o.ok]), [['ABC-1', true], ['ABC-2', false], ['ABC-3', false], ['ABC-4', true]]);
  assert.equal(launchSummary('start', out), 'Started 2 of 4, each in its own Dev chat. Not started: ABC-2 (the Dev chat did not open); ABC-3 (Jira said 403).');
  assert.equal(launchSummary('review', out.filter((o) => o.ok)), 'Started the review of 2 of 2 in the background; each verdict waits in its Verdict card.');
});

test('Stop on a running row: in the pane and the menu; several running rows are stopped together (it asks nothing; Resume brings each back)', () => {
  const [t] = items({ tickets: [ticket()] });
  const running = focus(t!, { story: story(), start: startViewOf('started'), record });
  assert.ok(menuActionsOf(running).some((a) => a.id === 'run-stop'));
  assert.ok(!menuActionsOf(focus(t!, { story: story(), start: startViewOf('started'), record: { ...record, status: 'done' } })).some((a) => a.id === 'run-stop'));
  const two = commonActions([running, focus(t!, { story: story('ABC-2'), start: startViewOf('started'), record: { ...record, id: 'run:ABC-2', key: 'ABC-2' } })]);
  assert.equal(two.bulk.find((a) => a.key === 'run-stop')?.label, 'Stop (2)');
  // a run waiting on one of its questions can be stopped; one already stopped cannot; a review in the background can
  assert.equal(hasStoppableRun({ record: { ...record, status: 'waiting', gate: 'validation' } }), true);
  assert.equal(hasStoppableRun({ record: { ...record, status: 'waiting', gate: 'stopped' } }), false);
  assert.equal(hasStoppableRun({ record: { ...record, kind: 'agent', agent: 'review', status: 'running' } }), true);
  assert.equal(hasStoppableRun({ ticketReview: { key: 'ABC-1', chat: 'Review - ABC-1', running: true, background: { status: 'running', step: 'Check out the repos' } } }), true);
});
test('a bulk row\'s outcome is what its own action said, not what something else said meanwhile', async () => {
  let go!: () => void;
  const wait = new Promise<void>((r) => (go = r));
  const row = hearOne(async () => {
    await wait;
    heard('ABC-1 is yours.');
    await new Promise((r) => setTimeout(r, 5));
  });
  heard('Failed: the background read timed out');
  go();
  await new Promise((r) => setTimeout(r, 1));
  heard('Failed: another background read');
  assert.equal(await row, 'ABC-1 is yours.');
  assert.equal(await hearOne(async () => undefined), undefined, 'an action that says nothing did it');
});
