// S1: the PO surface over the S0 fakes: selection and the Overview as home, Refresh and the fetch policy, the focus panel's buttons run through the registry
// with consent, the chat echo through the bus, and the four hardlines proved BOTH ways (the refusal AND the allowed path).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PoEventBus } from '../actions/bus.js';
import { PO_ACTION_IDS } from '../actions/types.js';
import { optionsFor } from '../tracker/options.js';
import { NEEDS_YOU_KINDS, type TrackerKind } from '../tracker/types.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderCockpit } from '../../cockpit/render.js';
import { demoChangeDetail, demoLists, demoQuestionDetail, demoSurface, demoWatchingDetail, DEMO_DETAILS, DEMO_NOW } from './demo.js';
import { PO_ACTS, unreadByKey } from './surface.js';
import { demoWatch } from '../boards/demo.js';

const ALL_KINDS: readonly TrackerKind[] = [...NEEDS_YOU_KINDS, 'researching', 'drafting', 'creating-ticket', 'creating-batch', 'adhoc', 'watching'];
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

test('M2 home: nothing selected is the Overview; a click opens that row\'s focus; "← Overview" (back) returns; the selection is one', async () => {
  const d = demoSurface();
  assert.match(d.surface.focusHtml(), /data-view="overview"/);
  d.surface.select('needs-you:BILL-14');
  await tick();
  assert.match(d.surface.focusHtml(), /data-view="focus" data-id="needs-you:BILL-14"/);
  assert.match(d.surface.queueHtml(), /class="row tone-yellow sel"[^>]*data-id="needs-you:BILL-14"/);
  assert.deepEqual(d.reads.detail, ['BILL-14']);
  d.surface.select('needs-you:SHOP-41');
  assert.equal([...d.surface.queueHtml().matchAll(/aria-selected="true"/g)].length, 1);
  d.surface.deselect();
  assert.match(d.surface.focusHtml(), /data-view="overview"/);
  d.surface.select('needs-you:NOPE-1');
  assert.match(d.surface.focusHtml(), /data-view="overview"/, 'an unknown row is the Overview, not a crash');
});

test('M2 Refresh: the head button calls PoRefresher.refresh() once and re-reads the counts (forced); a second press while busy joins', async () => {
  const d = demoSurface();
  const done = d.surface.handle({ act: 'refresh' });
  assert.match(d.surface.queueHtml(), /aria-busy="true"/);
  await d.surface.handle({ act: 'refresh' });
  await done;
  assert.equal(d.reads.refresh, 1);
  assert.deepEqual(d.reads.counts.map((c) => c.force), [true]);
  assert.match(d.surface.queueHtml(), /Updated/);
  assert.match(d.surface.focusHtml(), /data-proj="SHOP"/, 'the Overview shows the counts once they are read');
});

test('M2 Refresh outside PO mode: the refresher refuses and the line says so; no PO read happens', async () => {
  const d = demoSurface({ refresh: async () => ({ ran: false, reason: 'not-po-mode' }) });
  await d.surface.handle({ act: 'refresh' });
  assert.match(d.surface.queueHtml(), /Stale/);
  assert.match(d.surface.queueHtml(), /Dev mode/);
});

test('M2 fetch policy: the counts are asked for the configured projects only, and the Overview lists no other', async () => {
  const d = demoSurface({ projects: () => ['SHOP', 'BILL'] });
  await d.surface.loadCounts();
  assert.deepEqual(d.reads.counts[0]!.projects, ['SHOP', 'BILL']);
  const html = d.surface.focusHtml();
  assert.match(html, /data-proj="SHOP"/);
  assert.doesNotMatch(html, /data-proj="OPS"/, 'a project that is not configured is not drawn even if the read returned it');
  const none = demoSurface({ projects: () => [] });
  await none.surface.loadCounts();
  assert.equal(none.reads.counts.length, 0, 'no project, no request');
});

test('M2 Watching, filter and sort: collapse is kept per user, "N more" reveals the rest, the sort cycles', async () => {
  const d = demoSurface();
  assert.doesNotMatch(d.surface.queueHtml(), /SHOP-70/);
  await d.surface.handle({ act: 'po-group', data: 'watching' });
  assert.match(d.surface.queueHtml(), /SHOP-70/);
  await d.surface.handle({ act: 'po-more' });
  assert.equal([...d.surface.queueHtml().matchAll(/data-id="watching:/g)].length, 31);
  await d.surface.handle({ act: 'po-sort' });
  assert.equal(d.surface.sort, 'key');
  // The Sort dropdown names the order it picks.
  await d.surface.handle({ act: 'po-sort', data: 'needs' });
  assert.equal(d.surface.sort, 'needs');
  await d.surface.handle({ act: 'po-sort', data: 'needs' });
  assert.equal(d.surface.sort, 'needs', 'picking the order already on keeps it');
  await d.surface.handle({ act: 'po-sort', data: 'key' });
  assert.equal(d.surface.sort, 'key');
  await d.surface.handle({ act: 'po-filter', text: 'bill' });
  assert.equal(d.surface.filter, 'bill');
  d.surface.setQuery('rounding');
  assert.doesNotMatch(d.surface.queueHtml(), /SHOP-41/);
  assert.equal(await d.surface.handle({ act: 'something-dev' }), false, 'the top bar\'s acts are not the PO surface\'s');
});

test('New batch / New ticket with no PO project set ask which projects to follow, then go on; cancelled, nothing opens and the Overview says why', async () => {
  let list: string[] = [];
  const asked: string[] = [];
  let typed: string[] = [];
  const d = demoSurface({ projects: () => list, pickProjects: async () => (asked.push('asked'), (list = typed), typed) });
  await d.surface.handle({ act: 'po-new-batch' });
  assert.equal(asked.length, 1);
  assert.doesNotMatch(d.surface.focusHtml(), /New batch<\/span><\/div>/, 'cancelled: no source box');
  assert.match(d.surface.focusHtml(), /No PO projects yet: pick the Jira projects PO mode follows \(jobs\.po\.projects\), then try again\./);
  typed = ['SHOP'];
  await d.surface.handle({ act: 'po-new-batch' });
  assert.equal(asked.length, 2);
  assert.match(d.surface.focusHtml(), /SHOP · New ticket/, 'picked: the source box opens in the picked project');
  await d.surface.handle({ act: 'po-new-batch' });
  assert.equal(asked.length, 2, 'projects set: not asked again');
});

test('M3 a reply: Send posts through quickReply with the person\'s yes for exactly the registry\'s text, then the item is resolved and the Overview is home', async () => {
  const d = demoSurface();
  d.surface.select('needs-you:BILL-14');
  await tick();
  await d.surface.handle({ act: 'po-option', data: 'quickReply', id: 'needs-you:BILL-14', text: 'Round each line.', flag: true });
  assert.equal(d.rig.writes.length, 1);
  const w = d.rig.writes[0]!;
  assert.equal(w.op.kind, 'comment');
  assert.equal(w.consent.via, 'panel-click');
  assert.equal(w.consent.text, d.rig.registry.confirmationFor('quickReply', { key: 'BILL-14', text: 'Round each line.', recordAsDecision: true }).ok ? (d.rig.registry.confirmationFor('quickReply', { key: 'BILL-14', text: 'Round each line.', recordAsDecision: true }) as { text: string }).text : '');
  assert.equal(d.rig.state.decisions('BILL-14').length, 1, 'recorded as a decision when ticked');
  assert.match(d.surface.focusHtml(), /data-view="overview"/);
  assert.match(d.surface.focusHtml(), /Commented on BILL-14/);
  assert.ok(d.reads.refresh >= 1, 'the tracker is read again so the item leaves Needs you');
  assert.ok(d.rig.state.activity('BILL-14').some((a) => /replied on BILL-14 in the panel/.test(a.text)), 'recorded in the item\'s own history');
});

test('M3 a reply with nothing written sends nothing, and the thumbs are recorded without a write', async () => {
  const d = demoSurface();
  d.surface.select('needs-you:BILL-14');
  await tick();
  await d.surface.handle({ act: 'po-option', data: 'quickReply', id: 'needs-you:BILL-14', text: '   ' });
  assert.equal(d.rig.writes.length, 0);
  assert.match(d.surface.focusHtml(), /Write the reply first/);
  await d.surface.handle({ act: 'po-option', data: 'acknowledge-up', id: 'needs-you:BILL-14' });
  assert.equal(d.rig.writes.length, 0, 'a thumb is never a comment');
  assert.ok(d.rig.state.acknowledgedAt('BILL-14') !== undefined);
});

test('M3 consent, both ways: Disapprove writes only after the person says yes to the registry\'s text; a "no" writes nothing', async () => {
  const d = demoSurface();
  d.rig.changes.set('SHOP-33|10042-0', { id: '10042-0', key: 'SHOP-33', field: 'description', by: 'G. Hopper', before: 'up to 140', after: 'up to 200', at: 1 });
  d.surface.select('needs-you:SHOP-33');
  d.surface.seedDetail('SHOP-33', demoChangeDetail());
  d.answer.yes = false;
  await d.surface.handle({ act: 'po-option', data: 'revertChange', id: 'needs-you:SHOP-33' });
  assert.equal(d.rig.writes.length, 0, 'no consent, no write');
  assert.equal(d.asked.length, 1);
  assert.match(d.surface.focusHtml(), /Nothing was written/);
  d.answer.yes = true;
  await d.surface.handle({ act: 'po-option', data: 'revertChange', id: 'needs-you:SHOP-33' });
  assert.equal(d.rig.writes.length, 1);
  assert.deepEqual(d.rig.writes[0]!.op, { kind: 'restore', key: 'SHOP-33', field: 'description', text: 'up to 140' });
  assert.equal(d.rig.writes[0]!.consent.text, d.asked[1], 'the yes was for exactly the text shown');
});

test('M3 Approve is local (no write); Open in Jira and Open in chat navigate and do not resolve the item', async () => {
  const d = demoSurface();
  d.rig.changes.set('SHOP-33|10042-0', { id: '10042-0', key: 'SHOP-33', field: 'description', by: 'G. Hopper', before: 'a', after: 'b', at: 1 });
  d.surface.select('needs-you:SHOP-33');
  d.surface.seedDetail('SHOP-33', demoChangeDetail());
  await d.surface.handle({ act: 'po-option', data: 'openInJira', id: 'needs-you:SHOP-33' });
  await d.surface.handle({ act: 'po-option', data: 'openInChat', id: 'needs-you:SHOP-33' });
  assert.deepEqual(d.rig.views, ['jira SHOP-33', 'chat SHOP-33']);
  assert.match(d.surface.focusHtml(), /data-view="focus"/, 'navigation leaves the item where it is');
  await d.surface.handle({ act: 'po-option', data: 'keepChange', id: 'needs-you:SHOP-33' });
  assert.equal(d.rig.writes.length, 0);
  assert.equal(d.rig.state.changeKept('SHOP-33', '10042-0'), true);
  assert.match(d.surface.focusHtml(), /data-view="overview"/, 'resolved: back to the Overview');
});

test('Hardline PO mode only: in Dev mode the registry refuses every panel action, nothing is written, the item stays', async () => {
  const d = demoSurface({}, 'dev');
  d.surface.select('needs-you:BILL-14');
  await tick();
  await d.surface.handle({ act: 'po-option', data: 'quickReply', id: 'needs-you:BILL-14', text: 'hello' });
  assert.equal(d.rig.writes.length, 0);
  assert.match(d.surface.focusHtml(), /Dev mode/);
  assert.match(d.surface.focusHtml(), /data-view="focus"/);
});

test('Hardline intent is a person\'s only: no panel option, action or parameter can write an intent', async () => {
  const d = demoSurface();
  assert.ok(!(PO_ACTION_IDS as readonly string[]).some((id) => /intent/i.test(id)), 'no action is an intent writer');
  assert.ok(!(PO_ACTS as readonly string[]).some((a) => /intent/i.test(a)));
  const r = await d.rig.registry.invoke('quickReply', { key: 'BILL-14', text: 'x', intent: 'The What is ...' }, { origin: 'panel', consent: { via: 'panel-click', text: 'x' } });
  assert.equal(r.ok, false, 'an intent parameter is refused, never ignored');
  assert.equal(d.rig.writes.length, 0);
  // and the panel never claims a validation it was not given (render.test.ts), nor offers an edit of What / Why
  d.surface.select('needs-you:BILL-14');
  d.surface.seedDetail('BILL-14', demoQuestionDetail());
  assert.doesNotMatch(d.surface.focusHtml(), /<textarea[^>]*id="po-(what|why|intent)/);
});

test('Hardline never close or duplicate work in flight: no option of any tracker kind closes, transitions or duplicates a ticket', () => {
  for (const kind of ALL_KINDS) {
    const item = { ...demoSurfaceItem(), kind, key: kind === 'creating-batch' ? 'Batch #3' : 'SHOP-1' };
    for (const o of optionsFor(item)) {
      assert.doesNotMatch(`${o.id} ${o.label} ${o.action ?? ''}`, /close|duplicate|transition|resolve ticket|delete/i, `${kind}: ${o.id}`);
    }
  }
  // S4 (on purpose): the Board's Close as done / duplicate IS a registry action now, `closeTicket`, and the ONLY one; it refuses work in flight at write time (po/board tests).
  assert.deepEqual((PO_ACTION_IDS as readonly string[]).filter((id) => /close|duplicate|transition|delete/i.test(id)), ['closeTicket']);
});

test('M4 chat echo: an action run from chat opens and fills the focus panel live ("Filled from chat"), on the area it changed', async () => {
  const bus = new PoEventBus();
  const d = demoSurface({ events: bus });
  d.surface.start();
  assert.match(d.surface.focusHtml(), /data-view="overview"/);
  bus.emit({ type: 'filled-from-chat', key: 'SHOP-33', area: 'ACCs', text: 'Criterion 2 changed to 200 characters.', at: 1 });
  await tick();
  const html = d.surface.focusHtml();
  assert.match(html, /data-id="needs-you:SHOP-33"/);
  assert.match(html, />Filled from chat · [^<]+</);
  assert.match(html, /Chat is working here/);
  assert.match(html, /role="tab" class="tab on"[^>]*data-data="accs"/);
  bus.emit({ type: 'focus', key: 'BILL-14', at: 2 });
  assert.match(d.surface.focusHtml(), /data-id="needs-you:BILL-14"/);
  assert.doesNotMatch(d.surface.focusHtml(), /Filled from chat/, 'the tag belongs to the ticket the chat filled');
  d.surface.dispose();
  bus.emit({ type: 'focus', key: 'SHOP-41', at: 3 });
  assert.match(d.surface.focusHtml(), /data-id="needs-you:BILL-14"/, 'disposed: it no longer listens');
});

test('M4 a notification opens its ticket\'s focus panel with "Notified" on the newest activity row; an unknown ticket opens nothing', async () => {
  const d = demoSurface();
  assert.equal(d.surface.openKey('NOPE-9'), false);
  assert.equal(d.surface.openKey('BILL-14', DEMO_NOW - 9 * 60_000), true);
  await tick();
  assert.match(d.surface.focusHtml(), /Notified · 9 m ago/);
  assert.equal(d.surface.trayItems().find((i) => i.key === 'BILL-14')?.ref.key, 'BILL-14');
  assert.deepEqual(unreadByKey({ 'key:SHOP-41': 2, 'pr:x#1': 1 }), { 'SHOP-41': 2 });
});

test('M3 the detail is read for the clicked item only, once, and again after the tracker was re-read', async () => {
  const d = demoSurface();
  d.surface.select('needs-you:BILL-14');
  await tick();
  d.surface.select('needs-you:BILL-14');
  assert.deepEqual(d.reads.detail, ['BILL-14']);
  await d.surface.refresh();
  d.surface.select('needs-you:BILL-14');
  await tick();
  assert.deepEqual(d.reads.detail, ['BILL-14', 'BILL-14']);
  assert.ok(Object.keys(DEMO_DETAILS).length >= 3);
});

function demoSurfaceItem() {
  return demoSurface().surface.items()[0]!;
}

// ---- a Jira ticket's Classification is picked on the page ----

/** SHOP-70 (Highest, no epic, labels copy + returns, component Content) open on its Classification tab; every registry call recorded. */
async function classTab(over: Parameters<typeof demoSurface>[0] = {}, detail?: Partial<ReturnType<typeof demoWatchingDetail>>) {
  const d = demoSurface(over);
  const calls: { id: string; params: unknown }[] = [];
  const invoke = d.rig.registry.invoke.bind(d.rig.registry);
  d.rig.registry.invoke = ((id: string, params: never, call: never) => (calls.push({ id, params }), invoke(id, params, call))) as typeof d.rig.registry.invoke;
  d.surface.select('watching:SHOP-70');
  await tick();
  if (detail) d.surface.seedDetail('SHOP-70', { ...demoWatchingDetail(), ...detail });
  await d.surface.handle({ act: 'po-tab', data: 'class' });
  return { ...d, calls };
}

test('Classification: four in-page pickers, drawn closed under their field, with the project\'s lists (the value it holds marked); no editor pick is left', async () => {
  const { surface } = await classTab();
  const html = surface.focusHtml();
  assert.deepEqual([...html.matchAll(/data-cpick="SHOP-70:([a-z]+)"/g)].map((m) => m[1]), ['priority', 'epic', 'labels', 'components']);
  assert.equal([...html.matchAll(/aria-haspopup="listbox" aria-expanded="false" data-act="po-pick" data-data="open"/g)].length, 4);
  assert.equal([...html.matchAll(/<div class="menu" role="listbox"[^>]* hidden style="top: 56px/g)].length, 4, 'each list sits right under its field, closed until clicked');
  for (const p of ['Highest', 'High', 'Medium', 'Low']) assert.match(html, new RegExp(`data-act="po-classify" data-data="priority" data-id="${p}"`));
  assert.match(html, /data-data="priority" data-id="Highest" data-filter="[^"]*" data-now="1"/, 'the priority it has');
  assert.match(html, /data-data="epic" data-id="" data-filter=" none" data-now="1">[\s\S]*?None/, 'Epic offers None (and it is None now)');
  assert.match(html, /data-data="epic" data-id="SHOP-9" data-filter="shop-9 guest checkout"><span class="k mono">SHOP-9<\/span><span>Guest checkout<\/span>/, 'an epic filters by key and summary');
  assert.match(html, /role="listbox" aria-multiselectable="true" hidden[^>]*><div[^>]*><input class="pg-inp" data-po-search placeholder="Search labels"/);
  assert.match(html, /class="mi on" role="option" aria-selected="true" data-act="po-pick" data-data="tick" data-id="copy"[^>]*data-now="1"><span class="cbx"/, 'a label it has is ticked');
  assert.match(html, /class="mi" role="option" aria-selected="false" data-act="po-pick" data-data="tick" data-id="ux"/);
  assert.match(html, /data-act="po-pick" data-data="apply" data-id="labels">Apply<\/button>/);
  assert.match(html, /data-act="po-pick" data-data="apply" data-id="components">Apply<\/button>/);
  assert.match(html, /data-data="tick" data-id="Content"[^>]*data-now="1"/);
  const wire = readFileSync(join(__dirname, 'wire.ts'), 'utf8');
  assert.doesNotMatch(wire, /classify: async|priority of|Tick the \$\{field\}/, 'the editor pick is gone');
  assert.match(wire, /classifyLists: tickets\.lists/);
  // New board and the project of a story from ITSM ask in the page too (cockpit/pageAsk.ts); the editor is only the fallback when the page is not shown
  assert.equal([...wire.matchAll(/showQuickPick\(|showInputBox\(|showWarningMessage\(|showInformationMessage\([^)]*modal/g)].length, 0, 'no PO question opens an editor popup of its own');
  assert.match(wire, /askPerson\(/);
});

test('Classification: a pick on the page runs the same action as the editor pick did (and asks its yes); the value it holds runs nothing', async () => {
  const d = await classTab();
  const run = async (data: string, o: { id?: string; ids?: string[] }) => {
    await d.surface.handle({ act: 'po-classify', data, ...o });
    await tick();
  };
  await run('priority', { id: 'Highest' });
  await run('epic', { id: '' });
  await run('labels', { ids: ['returns', 'copy'] });
  await run('components', { ids: ['Content'] });
  assert.deepEqual(d.calls, [], 'the value it holds: nothing runs');
  assert.equal(d.asked.length, 0, 'and nothing is asked');
  await run('priority', { id: 'Medium' });
  await run('epic', { id: 'SHOP-9' });
  await run('labels', { ids: ['returns', 'ux'] });
  await run('components', { ids: [] });
  assert.deepEqual(d.calls, [
    { id: 'setPriority', params: { key: 'SHOP-70', priority: 'Medium' } },
    { id: 'setEpic', params: { key: 'SHOP-70', epic: 'SHOP-9' } },
    { id: 'setLabels', params: { key: 'SHOP-70', add: ['ux'], remove: ['copy'] } },
    { id: 'setComponents', params: { key: 'SHOP-70', add: [], remove: ['Content'] } },
  ]);
  assert.equal(d.asked.length, 4, 'each write asked its own yes');
  const withEpic = await classTab({}, { epic: 'SHOP-5 Order exports' });
  assert.match(withEpic.surface.focusHtml(), /data-data="epic" data-id="SHOP-5"[^>]*data-now="1"/);
  await withEpic.surface.handle({ act: 'po-classify', data: 'epic', id: 'SHOP-5' });
  await withEpic.surface.handle({ act: 'po-classify', data: 'epic', id: '' });
  assert.deepEqual(withEpic.calls, [{ id: 'setEpic', params: { key: 'SHOP-70' } }], 'None takes it out of its epic; its own epic again does nothing');
});

test('Classification: the lists are read when the tab is shown (Loading… meanwhile), once for the window; Refresh reads them anew', async () => {
  const reads: { project: string; force: boolean }[] = [];
  let answer!: (l: ReturnType<typeof demoLists>) => void;
  const d = await classTab({ classifyLists: { read: (project, force) => (reads.push({ project, force: force === true }), new Promise((r) => (answer = r))) } });
  const loading = d.surface.focusHtml();
  assert.equal([...loading.matchAll(/<span class="pload">Loading…<\/span>/g)].length, 4);
  assert.equal([...loading.matchAll(/aria-busy="true"/g)].length, 4);
  assert.match(loading, /role="listbox" hidden[^>]*><span class="lbl mlbl">Priority<\/span><p class="muted small" role="status"[^>]*>Loading…<\/p>/, 'opened while loading, the list says so');
  d.surface.focusHtml();
  assert.deepEqual(reads, [{ project: 'SHOP', force: false }], 'one read, however often the tab is drawn');
  const before = d.redraws.n;
  answer(demoLists('SHOP'));
  await tick();
  assert.ok(d.redraws.n > before, 'the page is drawn again when they arrive');
  assert.doesNotMatch(d.surface.focusHtml(), /Loading…/);
  assert.match(d.surface.focusHtml(), /data-data="priority" data-id="Medium"/);
  await d.surface.handle({ act: 'po-tab', data: 'activity' });
  await d.surface.handle({ act: 'po-tab', data: 'class' });
  d.surface.focusHtml();
  assert.equal(reads.length, 1, 'kept for the window');
  await d.surface.handle({ act: 'refresh' });
  d.surface.focusHtml();
  assert.deepEqual(reads[1], { project: 'SHOP', force: true }, 'Refresh: read anew');
});

test('Classification: a failed read says so on the page (no modal), the pickers are off, and Read the lists again reads them anew', async () => {
  const reads: boolean[] = [];
  let fail = true;
  const d = await classTab({ classifyLists: { read: async (_p, force) => { reads.push(force === true); if (fail) throw new Error('Jira answered 503'); return demoLists('SHOP'); } } });
  d.surface.focusHtml();
  await tick();
  const html = d.surface.focusHtml();
  assert.match(html, /<p class="caution tone-yellow" role="status">The lists of SHOP could not be read from Jira, so nothing can be picked here yet: Jira answered 503<\/p>/);
  assert.equal([...html.matchAll(/class="pick[^"]*" title="The lists of SHOP could not be read" disabled aria-disabled="true"/g)].length, 4);
  assert.doesNotMatch(html, /role="listbox"/);
  assert.match(html, /data-act="po-classify" data-data="reload">Read the lists again/);
  assert.equal(d.asked.length, 0, 'nothing modal');
  fail = false;
  await d.surface.handle({ act: 'po-classify', data: 'reload' });
  d.surface.focusHtml();
  await tick();
  assert.deepEqual(reads, [false, true]);
  assert.match(d.surface.focusHtml(), /data-data="priority" data-id="Medium"/);
  const partial = await classTab({ classifyLists: { read: async () => ({ ...demoLists('SHOP'), labels: [], problems: ['Labels could not be read: timeout'] }) } });
  partial.surface.focusHtml();
  await tick();
  assert.match(partial.surface.focusHtml(), /<p class="caution tone-yellow" role="status">Labels could not be read: timeout<\/p>/, 'a list that could not be read says so; the others work');
});

test('The page script: a Classification option posts its value, the one the field holds posts nothing, Apply posts the ticks only when they changed', () => {
  const script = renderCockpit({ queue: { items: [], ignoredCount: { prs: 0, tickets: 0 }, needsYou: 0, counts: { 'needs-you': 0, running: 0, watching: 0, backlog: 0 }, ignoreErrors: [] }, filter: 'all', query: '', showIgnored: false, top: { mode: 'po', sidecar: 'up', autonomous: false, unread: 0, version: '2.5.4' }, now: DEMO_NOW, unread: {} } as never);
  assert.match(script, /if \(act === 'po-classify' && t\.closest\('\[data-cpick\]'\)\) \{\s*cpClose\(true\);\s*if \(!t\.hasAttribute\('data-now'\)\) post\(\{ type: 'act', act, data, id: t\.getAttribute\('data-id'\) \|\| '' \}\);/);
  assert.match(script, /const same = opts\.every\(\(m\) => \(m\.getAttribute\('aria-selected'\) === 'true'\) === m\.hasAttribute\('data-now'\)\);/);
  assert.match(script, /if \(!same\) post\(\{ type: 'act', act: 'po-classify', data: t\.getAttribute\('data-id'\), ids \}\);/);
});

test('"Mark backlog ready" on the ticket page stages through Pending changes exactly as the board\'s menu does: nothing is written until Apply', async () => {
  const ref: { hub?: ReturnType<typeof demoSurface>['rig']['pending'] } = {};
  const d = demoSurface({ watch: demoWatch(DEMO_NOW), pending: () => ref.hub });
  ref.hub = d.rig.pending;
  d.surface.select('watching:SHOP-70');
  await tick();
  await d.surface.handle({ act: 'po-watch', data: 'stage-many:markBacklogReady', id: 'SHOP-70' });
  assert.deepEqual(d.rig.pending.list().map((c) => [c.key, c.action]), [['SHOP-70', 'markBacklogReady']]);
  assert.equal(d.rig.writes.length, 0, 'staged, not written');
  assert.match(d.surface.focusHtml(), /class="msg" role="status">Staged 1 change: apply it in Pending changes above\./, 'said on the ticket page too');
});

test('A PO ticket waiting its turn in the pacer reads Running, Queued; then it goes back', async () => {
  const { JiraPacer } = await import('../../jira/pacer.js');
  const pacer = new JiraPacer({ gapMs: () => 0 });
  const d = demoSurface({ pacer } as never);
  await d.surface.refresh();
  const key = d.surface.items().find((i) => i.group === 'needs-you')!.key;
  pacer.mark([key]);
  const q = d.surface.items().find((i) => i.key === key)!;
  assert.deepEqual([q.group, q.kind, q.pill], ['running', 'queued', 'Queued']);
  pacer.unmark(key);
  assert.notEqual(d.surface.items().find((i) => i.key === key)!.group, 'running');
});

test('C-07 a card whose item left the list never runs on the selected other ticket: "That card changed", nothing posted', async () => {
  const d = demoSurface();
  d.surface.select('needs-you:BILL-14');
  await tick();
  await d.surface.handle({ act: 'po-option', data: 'quickReply', id: 'needs-you:GONE-99', text: 'Yes, use Stripe' });
  assert.equal(d.rig.writes.length, 0, 'nothing is posted on BILL-14');
  assert.match(d.surface.focusHtml(), /That card changed; nothing was sent/);
});
