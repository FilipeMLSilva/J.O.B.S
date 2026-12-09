// The Batch view through the PO surface (the object the cockpit page talks to): the header and bar, ONE decision card at a time (the type for all, the grouped
// questions with "applies to N items", Ready to create), the count tiles, collapsed selectable rows (Ready / Gap / Duplicate "Merged into Ticket #n" / Dropped "Not created"),
// the expanded Defect template, "Shared by all N", the tracker's batch row that expands into its tickets, one ticket followed on its own, and the partial result.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PoEventBus } from '../actions/bus.js';
import { PoSurface } from '../cockpit/surface.js';
import { createRig, LISTS } from '../create/fakes.js';

const LINES = [
  'Checkout button does nothing on Safari 17',
  'Discount code accepted twice',
  'Basket empties after login on Android app',
  'Price shows 0,00 for bundle items',
  'Safari checkout button dead',
  'Checkout button does nothing on safari 17',
  'Typo in shipping banner',
];

function make(over: Partial<ConstructorParameters<typeof PoSurface>[0]> = {}) {
  const rig = createRig();
  rig.jira.hits = [{ key: 'SHOP-44', summary: 'Basket empties after login on the Android app' }];
  const bus = new PoEventBus();
  const asked: string[] = [];
  const answer = { yes: true };
  const view = { needsYou: [], running: [], watching: [], needYouCount: 0, watchingCount: 0, needsSetup: false };
  const confirm = async (t: string): Promise<boolean> => (asked.push(t), answer.yes);
  const surface = new PoSurface({
    registry: rig.create,
    confirm,
    refresh: async () => ({ ran: true as const, view }),
    view: () => view,
    detail: async (item) => ({ key: item.key, project: item.project, title: item.title, labels: [], components: [], stage: 1, edge: [], accs: [], activity: [], decisions: [], evidence: [] }),
    counts: async () => ({ counts: {}, names: { SHOP: 'checkout' }, failed: {}, at: 1 }),
    projects: () => ['SHOP', 'BILL'],
    events: bus,
    isCollapsed: () => false,
    setCollapsed: () => undefined,
    focused: () => true,
    now: () => 4_000,
    changed: () => undefined,
    create: { registry: rig.create, tickets: rig.service, lists: { peek: () => LISTS, read: async () => LISTS }, confirm, projectName: () => 'checkout' },
    batch: { registry: rig.create, batches: rig.batches, lists: { peek: () => LISTS, read: async () => LISTS }, confirm, projectName: () => 'checkout' },
    localCreations: () => rig.creations.list(),
    localDrafts: () => rig.combined.all(),
    ...over,
  });
  return { rig, surface, asked, answer };
}

type Rig = ReturnType<typeof make>;
const flat = (h: string): string => h.replace(/<svg.*?<\/svg>/g, '');
const html = (s: Rig): string => s.surface.focusHtml();
const batchAct = (s: Rig, op: string, id?: string, text?: string, ids?: string[]) => s.surface.handle({ act: 'po-batch', data: op, ...(id !== undefined ? { id } : {}), ...(text !== undefined ? { text } : {}), ...(ids ? { ids } : {}) });

async function opened(lines = LINES) {
  const s = make();
  const r = await s.rig.create.invoke('newBatch', { text: lines.join('\n'), label: 'QA report, sprint 14' }, { origin: 'panel' });
  assert.ok(r.ok, r.message);
  s.surface.select('running:Batch #1');
  return s;
}

const openIds = (s: Rig): string[] => s.rig.store.itemsOf('Batch #1').filter((t) => !t.batch?.mergedInto && !t.batch?.dropped).map((t) => t.id);

async function ready(s: Rig, type = 'Defect') {
  await batchAct(s, 'type', type, undefined, openIds(s));
  if (type === 'Defect') for (const f of ['where', 'steps', 'expected', 'actual']) await batchAct(s, 'answer', f, `${f} text`, openIds(s).filter((id) => s.rig.store.get(id)!.batch!.maybe?.choice !== undefined || !s.rig.store.get(id)!.batch!.maybe));
}

test('the header and bar follow the frame: "Batch #1", the count and the source, Open in chat and Discard batch, and the five steps with the bar on Split until the type is chosen', async () => {
  const s = await opened();
  const h = html(s);
  assert.match(h, /data-view="batch" data-id="Batch #1"/);
  assert.match(flat(h), /Batch #1<\/span><span class="lbl">SHOP · checkout · 7 tickets · QA report, sprint 14/);
  assert.match(h, /<h2 class="ft">Batch · QA report, sprint 14<\/h2>/);
  const bar = [...h.matchAll(/<li class="stage ([a-z ]*)"><i[^>]*><\/i><span>([^<]+)<\/span>/g)].map((m) => `${m[2]}:${m[1]!.trim() || 'wait'}`);
  assert.deepEqual(bar, ['Source:done', 'Split:current', 'Standardise:wait', 'Gaps:wait', 'Review &amp; create:wait']);
  assert.match(flat(h), />Open in chat<[\s\S]*>Discard batch</);
  assert.match(h, /<nav class="crumb pcrumb" aria-label="Breadcrumb" data-crumb><button type="button" class="quiet pcb" data-act="back">[\s\S]*?<span>Overview<\/span><\/button><span class="psep" aria-hidden="true">\/<\/span><span class="here" aria-current="page">Batch #1<\/span><\/nav><section class="card fcard">/, 'the one PO crumb, above the header card');
});

test('ONE decision card: first the type for all, as Dev\'s buttons in a compact card (one answer for the whole batch); nothing can be created yet', async () => {
  const s = await opened();
  const h = html(s);
  assert.equal([...h.matchAll(/class="decision/g)].length, 1);
  assert.match(h, /Needs you · Type/);
  assert.match(h, /What type are these 6 tickets\?/);
  assert.doesNotMatch(flat(h), /Applies to/, 'the type is one answer for the whole batch: no list');
  for (const t of ['Story', 'Defect', 'Task']) assert.match(flat(h), new RegExp(`data-act="po-batch" data-data="type" data-id="${t}"[^>]*>${t}<`));
  assert.doesNotMatch(h, /class="act small"/, 'Dev-size buttons, not small chips');
  assert.match(h, /<section class="decision tone-blue dcompact" data-po-gap="batch-ask" tabindex="-1">/, 'a compact card, not a big yellow block');
  assert.doesNotMatch(h, /What this means|After the type: the questions/, 'one line, no filler');
  assert.match(flat(h), /<button type="button" class="act" data-act="po-batch" data-data="create-all" disabled aria-disabled="true" title="Left before you can create: the type, a possible duplicate for 1 ticket, Why for 6 tickets\." data-busy="Creating…">Create tickets \(0\)<\/button>/, 'the header\'s Create tickets waits, saying why');
});

test('the rows, collapsed: checkbox, Ticket #n, title, type, state; a repeat says "Merged into Ticket #1", a dropped line "Not created", a possible duplicate is a Gap with its default', async () => {
  const s = await opened();
  s.rig.batches.drop('Ticket #7', true);
  await ready(s);
  const h = html(s);
  const rows = [...h.matchAll(/<details class="tgroup brow[^"]*" data-key="po-brow-(Ticket #\d+)" data-brow><summary>(.*?)<\/summary>/gs)].map((m) => [m[1]!, flat(m[2]!).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()]);
  assert.equal(rows.length, 7);
  assert.match(rows[2]![1]!, /Ticket #3 Basket empties after login on Android app · Maybe SHOP-44 · default: new defect Defect Gap/);
  assert.match(rows[5]![1]!, /Ticket #6 Checkout button does nothing on safari 17 · Merged into Ticket #1 Duplicate/);
  assert.match(rows[6]![1]!, /Ticket #7 Typo in shipping banner · Not created Dropped/);
  assert.match(rows[0]![1]!, /Ticket #1 Checkout button does nothing on Safari 17 Defect Ready/);
  assert.equal([...h.matchAll(/<details class="tgroup brow"[^>]* open>/g)].length, 0, 'rows start collapsed');
  // The counts are one compact line of pills beside the title, not five tiles
  assert.match(flat(h), /Drafts · 7 lines<\/p><p class="bsum" role="status">/);
  const pills = [...(h.match(/<p class="bsum" role="status">(.*?)<\/p>/)?.[1] ?? '').matchAll(/<span class="pill tone-([a-z]+)">([^<]+)<\/span>/g)].map((m) => `${m[2]}:${m[1]}`);
  assert.deepEqual(pills, ['4 ready:green', '1 with a gap:yellow', '1 merged:blue', '1 dropped:grey']);
  assert.doesNotMatch(h, /class="tile/);
  // a gap, a repeat and a dropped line cannot be ticked
  assert.match(h, /data-id="Ticket #3" aria-label="Select Ticket #3" disabled/);
  assert.match(h, /data-id="Ticket #1" aria-label="Select Ticket #1"(?! disabled)/);
});

test('grouped questions: ONE question for the tickets it applies to, asked once; answering fills only the ticked ones; the card moves on', async () => {
  const s = await opened();
  s.rig.batches.answer('Batch #1', 'maybe', 'new', ['Ticket #3']);
  await batchAct(s, 'type', 'Defect', undefined, openIds(s));
  let h = html(s);
  assert.match(h, /Needs you · Where/);
  assert.match(flat(h), /Applies to 6 items/);
  assert.match(flat(h), /data-pick="where" value="Ticket #1" checked/);
  await batchAct(s, 'answer', 'where', 'shop-web', ['Ticket #1', 'Ticket #2']);
  assert.equal(s.rig.store.get('Ticket #1')!.defect!.where, 'shop-web');
  assert.equal(s.rig.store.get('Ticket #3')!.defect?.where, undefined);
  h = html(s);
  assert.match(flat(h), /Applies to 4 items/, 'the question stays for the tickets it did not cover');
  await batchAct(s, 'answer', 'where', 'shop-web', ['Ticket #3', 'Ticket #4', 'Ticket #5', 'Ticket #7']);
  assert.match(html(s), /Needs you · Steps to reproduce/);
  const none = await batchAct(s, 'answer', 'steps', 'a', []);
  assert.ok(none);
  assert.match(html(s), /Tick at least one ticket/);
});

test('Ready to create: the header\'s Create tickets (N) is the primary (every ready one, or the ticked ones), the line under it says what is written; Select all ready; nothing is written before the click', async () => {
  const s = await opened(['One thing broke', 'Another thing broke', 'A third thing broke']);
  await ready(s);
  let h = flat(html(s));
  assert.doesNotMatch(h, /Create these tickets in the backlog\?|class="decision/, 'no Ready card: the header holds the act');
  assert.match(h, /<div class="fbtns"><button type="button" class="act primary" data-act="po-batch" data-data="create-all" title="Creates every ready ticket \(3\)\. Tick some to create only those\." data-busy="Creating…">Create tickets \(3\)<\/button><button type="button" class="act" data-act="po-batch" data-data="chat">Open in chat<\/button><button type="button" class="act ghost" data-act="po-batch" data-data="save">Save<\/button><button type="button" class="act ghost" data-act="po-batch" data-data="discard">Discard batch<\/button><\/div>/);
  assert.match(h, /<p class="startnote est" role="status">Ready to create 3 defects in SHOP: they go to the backlog, not to a sprint\. One write at a time, in order\. A refused ticket is not retried by itself: you decide\. A batch holds at most 25\. Nothing is written to Jira before the click\.<\/p>/);
  assert.deepEqual([...h.matchAll(/<button type="button" class="act[^"]*\bprimary\b[^"]*"(?![^>]*disabled)[^>]*>([^<]+)</g)].map((m) => m[1]), ['Create tickets (3)'], 'one primary on the page');
  assert.match(h, /<i class="dot tone-green" aria-hidden="true"><\/i><span>Ready to create 3 tickets<\/span>/, 'What\'s left says it');
  await batchAct(s, 'tick', 'Ticket #1');
  await batchAct(s, 'tick', 'Ticket #3');
  h = flat(html(s));
  assert.match(h, /data-data="create-selected" title="Creates the 2 ticked tickets; the rest stay drafts\." data-busy="Creating…">Create tickets \(2\)</);
  assert.match(h, /<span class="muted small" role="status">2 selected<\/span>/);
  assert.match(h, /<details class="tgroup brow sel" data-key="po-brow-Ticket #1"/, 'a ticked row is a selected row');
  await batchAct(s, 'tick-all');
  assert.match(flat(html(s)), />Create tickets \(3\)</);
  await batchAct(s, 'tick-all');
  assert.match(flat(html(s)), /data-data="create-all"[^>]*>Create tickets \(3\)</);
  await batchAct(s, 'save');
  assert.match(html(s), /Batch #1 is saved on this machine: 3 drafts\. Nothing is in Jira\./);
  assert.equal(s.rig.writes.length, 0, 'nothing reached Jira');
});

test('A Defect row opens into the SAME section cards as every ticket ("Defects have different formats, they shouldn\'t"): its own sections in a reporter\'s order, Steps as rows, Severity as the picker; its own Create this one, Open in chat and the "filled from chat" tag', async () => {
  const s = await opened(['Order email missing VAT line']);
  await ready(s);
  s.rig.batches.answer('Batch #1', 'steps', 'Place an order', ['Ticket #1'], 'chat');
  await batchAct(s, 'row', 'Ticket #1');
  const h = html(s);
  assert.deepEqual([...h.matchAll(/<details class="tgroup" data-key="po-sec-(\w+)"/g)].map((m) => m[1]), ['title', 'what', 'steps', 'expected', 'actual', 'where', 'environment', 'severity', 'edgeCases', 'classification'], 'no Why, no criteria: the Defect template has none');
  assert.match(flat(h), /data-key="po-sec-steps"[^>]*><summary><i class="chev"[^>]*><\/i><span class="gt">Steps to reproduce<\/span><span class="gs gq">How do we see it happen\?<\/span>/, 'the same header as every section, no Suggest (the reporter\'s facts)');
  assert.match(flat(h), /<li><span class="tm mono">1<\/span><span class="rt">Place an order<\/span><button[^>]*data-data="step-remove" data-id="1"/);
  assert.match(h, /data-po-field="df-steps-new"[^>]*data-po-enter|data-po-enter[^>]*data-po-field="df-steps-new"/, 'the inline add, like criteria');
  assert.match(h, /data-po-field="df-expected"/);
  assert.match(h, /data-data="pick-open" data-id="severity"/, 'Severity is the shared picker');
  assert.doesNotMatch(h, /data-po-field="bf:Ticket #1:where"/, 'no plain grid of bare fields');
  assert.match(flat(h), />Create this one<[\s\S]*>Open in chat</);
  assert.match(h, /Steps to reproduce filled from chat/);
  assert.equal(s.surface.focusHtml(), h);
});

test('Shared by all N: Epic, Labels and Components set once with Create\'s own pickers; the batch label is added to every ticket (said on the page)', async () => {
  const s = await opened(['One thing broke', 'Another thing broke']);
  await ready(s);
  let h = html(s);
  assert.match(flat(h), /Shared by all 2/);
  assert.match(h, /The label batch-1 is added to every ticket\./);
  await s.surface.handle({ act: 'po-draft', data: 'pick-open', id: 'epic' });
  h = html(s);
  assert.match(flat(h), /SHOP-9/);
  await s.surface.handle({ act: 'po-draft', data: 'pick-epic', id: 'SHOP-9' });
  await s.surface.handle({ act: 'po-draft', data: 'pick-open', id: 'labels' });
  await s.surface.handle({ act: 'po-draft', data: 'pick-labels', id: 'basket' });
  await s.surface.handle({ act: 'po-draft', data: 'pick-labels', id: 'guest' });
  await s.surface.handle({ act: 'po-draft', data: 'pick-open', id: 'components' });
  await s.surface.handle({ act: 'po-draft', data: 'pick-components', id: 'Basket' });
  const sh = s.rig.book.get('Batch #1')!.shared;
  assert.deepEqual([sh.epic?.key, sh.labels, sh.components], ['SHOP-9', ['basket', 'guest'], ['Basket']]);
  const d = s.rig.ports.drafts.draft('Ticket #1')!;
  assert.deepEqual([d.epic, d.labels, d.components], ['SHOP-9', ['basket', 'guest', 'refine-by-devs'], ['Basket']]); // every created ticket carries Refine by Devs
});

test('the tracker: ONE Running row "Creating - Batch #1 (n)" that expands into its Ticket #n rows, each with its state; a ticket can be followed on its own', async () => {
  const s = await opened(['One thing broke', 'Another thing broke', 'One thing broke!']);
  const q = flat(s.surface.queueHtml());
  assert.match(q, /Creating - Batch #1 \(3\)/);
  assert.match(q, /Creating/);
  const batchRow = s.surface.items().find((i) => i.key === 'Batch #1')!;
  assert.equal(batchRow.group, 'running');
  assert.deepEqual(batchRow.children!.map((c) => c.key), ['Ticket #1', 'Ticket #2', 'Ticket #3']);
  assert.match(batchRow.children![2]!.detail, /Merged/);
  s.surface.select('running:Ticket #2');
  const h = html(s);
  assert.match(h, /data-view="batch-ticket" data-id="Ticket #2"/);
  assert.match(flat(h), /in Batch #1 · line 2 of QA report, sprint 14/);
  assert.match(flat(h), /data-act="po-batch" data-data="whole"><span>Batch #1<\/span><\/button><span class="psep" aria-hidden="true">\/<\/span><span class="here" aria-current="page">Ticket #2</);
});

test('the batch row follows every change without a Jira read: a ticket answered, created, the batch closing', async () => {
  const s = await opened(['One thing broke', 'Another thing broke']);
  const before = s.surface.items().find((i) => i.key === 'Batch #1')!.children!.map((c) => c.detail);
  assert.match(before[0]!, /Gap/);
  await ready(s);
  const after = s.surface.items().find((i) => i.key === 'Batch #1')!.children!.map((c) => c.detail);
  assert.match(after[0]!, /Ready/);
});

test('Create selected from the panel: one write at a time, after the click; the created ones move to Created with their keys, a refused one says why and is offered Retry; the batch stays', async () => {
  const s = await opened(['One thing broke', 'Another thing broke', 'A third thing broke']);
  await ready(s);
  await batchAct(s, 'tick', 'Ticket #1');
  await batchAct(s, 'tick', 'Ticket #2');
  assert.equal(s.rig.writes.length, 0);
  s.rig.writerAnswer.next = undefined;
  await batchAct(s, 'create-selected');
  assert.equal(s.rig.writes.length, 2, 'exactly the two ticked');
  assert.ok(s.rig.writes.every((w) => w.op.kind === 'createTicket' && w.op.batchId === 'Batch #1' && w.consent.via === 'panel-click'));
  let h = html(s);
  assert.match(flat(h), /Created \(2\)/);
  assert.match(flat(h), /Ticket #1<\/span><span class="rt">One thing broke<\/span><span class="mono">SHOP-101/);
  assert.match(flat(h), /Still drafts · 1 of 3 lines/);
  assert.match(flat(h), /<span class="pill tone-green">2 created<\/span>/);
  // a refused one: Jira's reason is said, Retry is offered, and it is not retried by itself
  s.rig.writerAnswer.next = { kind: 'refused', reason: 'the field Severity is not available for defects in the Checkout component' };
  await batchAct(s, 'create-one', 'Ticket #3');
  h = html(s);
  assert.match(flat(h), /Needs you · Jira refused 1 ticket/);
  assert.match(flat(h), /Retry “A third thing broke”\?/);
  assert.match(flat(h), /Jira refused: the field Severity is not available/);
  assert.match(flat(h), /class="act primary"[^>]*>Create without Severity</, 'Jira named the field: the fix leads (M0b)');
  assert.match(flat(h), /class="act ghost"[^>]*>Try again</, 'Try again stays, second (2.5.4: the one word for it on every PO page)');
  const writes = s.rig.writes.length;
  await batchAct(s, 'create-all');
  assert.equal(s.rig.writes.length, writes, 'Create all leaves the refused one to the person');
  await batchAct(s, 'create-one', 'Ticket #3');
  assert.equal(s.rig.writes.length, writes + 1);
  assert.equal(s.rig.book.get('Batch #1')!.state, 'closed', 'no draft is left');
  assert.ok(!s.surface.items().some((i) => i.key === 'Batch #1'), 'the batch leaves the tracker with its last draft');
});

test('Discard batch asks first and deletes only the local drafts; the tracker row goes', async () => {
  const s = await opened(['One thing broke', 'Another thing broke']);
  s.answer.yes = false;
  await batchAct(s, 'discard');
  assert.equal(s.rig.store.itemsOf('Batch #1').length, 2, 'declined: nothing deleted');
  assert.match(s.asked[0]!, /Discard Batch #1: delete its 2 local drafts\. Nothing in Jira is touched/);
  s.answer.yes = true;
  await batchAct(s, 'discard');
  assert.equal(s.rig.store.itemsOf('Batch #1').length, 0);
  assert.equal(s.rig.writes.length, 0);
  assert.ok(!s.surface.items().some((i) => i.key === 'Batch #1'));
});

test('hardline 1 in the HTML the person sees: a ticket\'s Why is empty and stays empty until the person answers; no model text is in any field', async () => {
  const s = await opened(['One thing broke']);
  await batchAct(s, 'type', 'Story', undefined, ['Ticket #1']);
  s.rig.model.answer = () => '{"title": "A new title", "suggestion": "INVENTED WHY"}';
  await batchAct(s, 'standardise');
  await batchAct(s, 'row', 'Ticket #1');
  const h = html(s);
  assert.doesNotMatch(h, /INVENTED/);
  assert.match(h, /Needs you · Why/);
  assert.match(h, /Why is this ticket needed\?/, 'the question\'s grammar follows the count');
  assert.match(flat(h), /data-po-field="why"[^>]*><\/textarea>/, 'the open row\'s Why (the single page\'s section) is empty');
});

test('New batch (the panel\'s source): the box opens from the Overview; over 25 lines is refused in words with nothing drafted; a good list opens the batch', async () => {
  const s = make();
  await s.surface.handle({ act: 'po-new-batch' });
  let h = html(s);
  assert.match(h, /data-view="batch-source"/);
  assert.match(flat(h), /one ticket per line or list item of a list of different things \(at most 25, a repeated line merged into the first\)/);
  assert.match(h, /data-po-field="batch-source"/);
  assert.match(flat(h), /data-data="src-project" data-id="BILL"[^>]*>BILL</);
  await s.surface.handle({ act: 'po-batch', data: 'src-start', text: '   ' });
  assert.match(html(s), /Paste the list first\. Nothing was drafted\./);
  await s.surface.handle({ act: 'po-batch', data: 'src-start', text: Array.from({ length: 26 }, (_, i) => `Problem ${i + 1} on checkout`).join('\n') });
  assert.match(html(s), /26 lines\. A batch holds at most 25, so nothing was drafted/);
  assert.equal(s.rig.store.all().length, 0);
  await s.surface.handle({ act: 'po-batch', data: 'src-project', id: 'BILL' });
  await s.surface.handle({ act: 'po-batch', data: 'field', id: 'src:label', text: 'QA report' });
  await s.surface.handle({ act: 'po-batch', data: 'src-start', text: 'One thing broke\nAnother thing broke' });
  h = html(s);
  assert.match(h, /data-view="batch" data-id="Batch #1"/);
  assert.match(flat(h), /BILL · .*2 tickets · QA report/);
  assert.equal(s.rig.book.get('Batch #1')!.project, 'BILL');
  await s.surface.handle({ act: 'po-new-batch' });
  await s.surface.handle({ act: 'po-batch', data: 'src-cancel' });
  assert.doesNotMatch(html(s), /batch-source/);
});

test('the tracker draws the batch as ONE Running row that expands into its Ticket #n rows (state per row), five shown, then "N more" that shows the rest', async () => {
  const s = await opened(Array.from({ length: 9 }, (_, i) => `Thing number ${i + 1} is broken on the checkout page`));
  s.rig.batches.drop('Ticket #3', true);
  let q = s.surface.queueHtml();
  assert.equal([...q.matchAll(/class="row [^"]*tone-[a-z]+[^"]*"[^>]*data-id="running:Batch #1"/g)].length, 1, 'one row for the batch');
  const kids = [...q.matchAll(/<div class="row kid[^"]*"[^>]*data-id="running:(Ticket #\d+)"[\s\S]*?<span class="m">([^<]*)<\/span>/g)].map((m) => `${m[1]}:${m[2]}`);
  assert.deepEqual(kids, ['Ticket #1:Gap', 'Ticket #2:Gap', 'Ticket #3:Dropped', 'Ticket #4:Gap', 'Ticket #5:Gap']);
  assert.match(q, /<button type="button" class="more kidmore" data-act="po-kids" data-data="Batch #1">4 more<\/button>/);
  await s.surface.handle({ act: 'po-kids', data: 'Batch #1' });
  q = s.surface.queueHtml();
  assert.equal([...q.matchAll(/class="row kid/g)].length, 9);
  assert.doesNotMatch(q, /kidmore/);
  // a ticket row selects that ticket (it is followed on its own)
  s.surface.select('running:Ticket #4');
  assert.match(s.surface.focusHtml(), /data-view="batch-ticket" data-id="Ticket #4"/);
});

test('the page script keeps the Verdict text and a PO text box apart: a PO box (data-po-field) is never read back as the Verdict textarea (a pasted list once leaked into the next view\'s first box)', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  const all = src.match(/document\.querySelector\('textarea\.vtext[^']*'\)/g) ?? [];
  const keepers = all.filter((q) => q.includes(':not([data-po-field])'));
  assert.equal(keepers.length, 2, 'the redraw (before and after) reads the Verdict text only');
  assert.equal(all.length - keepers.length, 1, 'the one other reader is the Verdict / Plan send click');
});

test('per-ticket override in an expanded row: its own Epic, Labels and Components win over what the batch shares; the other tickets keep the shared ones', async () => {
  const s = await opened(['One thing broke', 'Another thing broke']);
  await ready(s);
  s.rig.batches.setShared('Batch #1', 'epic', ['SHOP-9']);
  s.rig.batches.setShared('Batch #1', 'labels', ['qa-sprint-14']);
  s.rig.batches.setShared('Batch #1', 'components', ['Checkout']);
  // The pickers of a row (same dropdowns as Shared by all), not text boxes
  await batchAct(s, 'row-pick-epic', 'Ticket #1:SHOP-5');
  await batchAct(s, 'row-pick-labels', 'Ticket #1:hotfix');
  await batchAct(s, 'row-pick-labels', 'Ticket #1:qa-sprint-14');
  await batchAct(s, 'row-pick-components', 'Ticket #1:Basket');
  const one = s.rig.ports.drafts.draft('Ticket #1')!;
  const two = s.rig.ports.drafts.draft('Ticket #2')!;
  assert.deepEqual([one.epic, one.labels, one.components], ['SHOP-5', ['hotfix', 'qa-sprint-14', 'refine-by-devs'], ['Basket']]); // every created ticket carries Refine by Devs
  assert.deepEqual([two.epic, two.labels, two.components], ['SHOP-9', ['qa-sprint-14', 'refine-by-devs'], ['Checkout']]);
  await batchAct(s, 'row', 'Ticket #1');
  assert.match(flat(html(s)), /data-key="po-sec-classification"[\s\S]*?data-data="pick-open" data-id="epic"[\s\S]*?SHOP-5/, 'the row\'s Details hold its own epic');
});

test('M0b: a Story ticket followed on its own shows the Create view\'s template sections (Title, What, Why, Acceptance criteria, Edge cases, Details), and a template click is the Create view\'s; a Defect gets its own sections in the same cards', async () => {
  const s = await opened(['One thing broke', 'Another thing broke']);
  await batchAct(s, 'type', 'Story', undefined, openIds(s));
  s.surface.select('running:Ticket #1');
  const h = flat(html(s));
  assert.match(h, /data-view="batch-ticket" data-id="Ticket #1"/);
  for (const sec of ['What', 'Why', 'Acceptance criteria', 'Edge cases', 'Details']) assert.match(h, new RegExp(sec), sec);
  assert.match(h, /data-po-template/, 'the Create template, not a separate fields card');
  assert.match(h, /data-act="po-draft"/);
  assert.doesNotMatch(h, /data-po-field="bf:Ticket #1:what-ro"/);
  // a template click reaches the Create view (not the batch's): a Propose answers with the Create view's sentence, shown on the ticket
  await s.surface.handle({ act: 'po-draft', data: 'propose', id: 'title' });
  assert.match(flat(html(s)), /class="caution tone-red" role="status">The model[\s\S]*?data-data="propose" data-id="title"[^>]*>Try again</, 'said in place, in the section, with Try again');
  // the Defect keeps its fields
  await batchAct(s, 'row-type', 'Ticket #1:Defect');
  const d = flat(html(s));
  assert.match(d, /data-po-template[\s\S]*data-key="po-sec-steps"[\s\S]*Steps to reproduce/, 'a Defect gets the same section cards, its own sections');
  assert.doesNotMatch(d, /data-key="po-sec-why"|data-key="po-sec-accs"/);
});

test('close-out: a batch\'s title says who the list is from ("QA report, sprint 14 from K. Johnson"), from the panel\'s source box and from the registry call the chat tool makes; with no reporter the title is as before', async () => {
  const s = make();
  await s.surface.handle({ act: 'po-new-batch' });
  assert.match(s.surface.focusHtml(), /data-po-field="bf:src:from"/, 'the source box asks who it is from, optional');
  await s.surface.handle({ act: 'po-batch', data: 'field', id: 'src:label', text: 'QA report, sprint 14' });
  await s.surface.handle({ act: 'po-batch', data: 'field', id: 'src:from', text: '  K. Johnson ' });
  await s.surface.handle({ act: 'po-batch', data: 'src-start', text: 'One thing broke\nAnother thing broke' });
  assert.equal(s.rig.book.get('Batch #1')!.from, 'K. Johnson', 'trimmed');
  assert.match(flat(html(s)), /SHOP · checkout · 2 tickets · QA report, sprint 14 from K\. Johnson/);
  assert.match(html(s), /<h2 class="ft">Batch · QA report, sprint 14<\/h2>/, 'the heading stays the list\'s name');
  // the chat tool carries it too
  const r = await s.rig.create.invoke('newBatch', { text: 'A\nB', label: 'Notes', from: 'A. Lovelace' }, { origin: 'panel' });
  assert.ok(r.ok, r.message);
  assert.equal(s.rig.book.get('Batch #2')!.from, 'A. Lovelace');
  // no reporter named: nothing is invented
  const r3 = await s.rig.create.invoke('newBatch', { text: 'C\nD', label: 'Plain' }, { origin: 'panel' });
  assert.ok(r3.ok, r3.message);
  assert.equal(s.rig.book.get('Batch #3')!.from, undefined);
  s.surface.select('running:Batch #3');
  assert.doesNotMatch(flat(html(s)), / from /);
});

test('New ticket has ONE button, Draft: it reads the text and says what it will make, with the other way one click away; nothing is drafted before that click', async () => {
  const s = make();
  await s.surface.handle({ act: 'po-new-batch' });
  let h = flat(html(s));
  assert.match(h, /<button type="button" class="act primary" data-act="po-batch" data-data="src-draft" title="[^"]+" data-from="batch-source"|data-data="src-draft"[^>]*data-from="batch-source"[^>]*>Draft</);
  assert.doesNotMatch(h, />Create ticket<|>Split into tickets</, 'the two buttons are one');
  assert.match(h, /<div class="fbtns"><button type="button" class="act ghost" data-act="po-batch" data-data="src-cancel">Cancel<\/button><\/div>/, 'Cancel top right, like the single page\'s actions');
  await s.surface.handle({ act: 'po-batch', data: 'src-draft', text: '  ' });
  assert.match(html(s), /Write or paste what it is about first\. Nothing was drafted\./);
  // a list of different things: a batch, with Keep as one
  await s.surface.handle({ act: 'po-batch', data: 'src-draft', text: '- Checkout button does nothing on Safari 17\n- Discount code accepted twice\n- Typo in shipping banner' });
  h = flat(html(s));
  assert.match(h, /<section class="decision tone-blue dcompact" data-src-decision><p class="dl">[^]*J\.O\.B\.S reads it<\/span><\/p><p class="dq">This looks like 3 tickets<\/p><p class="note2">A list of 3 items\./);
  assert.match(h, /data-data="src-start"[^>]*data-from="batch-source"[^>]*>Draft 3 tickets<\/button><button type="button" class="act" data-act="po-batch" data-data="src-single" data-from="batch-source" data-busy="Drafting…">Keep as one</);
  assert.match(h, /data-po-field="batch-source"[^>]*>- Checkout button does nothing on Safari 17\n/, 'the text stays in its box');
  assert.equal(s.rig.store.all().length, 0, 'nothing is drafted by Draft itself');
  // one topic, however long: one draft, with Split into tickets
  await s.surface.handle({ act: 'po-batch', data: 'src-draft', text: 'Guests lose their basket when they leave.\nToday it lives in the session only.\n\nKeep it for 7 days on the device.' });
  h = flat(html(s));
  assert.match(h, /<p class="dq">This looks like one ticket<\/p>/);
  assert.match(h, /data-data="src-single"[^>]*>Draft it<\/button><button[^>]*data-data="src-start"[^>]*>Split into tickets \(3\)</);
  // the click the decision names: the same entries as before (one draft with the text as its What, or newBatch)
  await s.surface.handle({ act: 'po-batch', data: 'src-single', text: 'Guests lose their basket when they leave.' });
  assert.match(html(s), /data-view="create"/);
  assert.equal(s.rig.store.all()[0]!.what, 'Guests lose their basket when they leave.');
});

test('Draft asks the model only when the rule cannot tell (once, the button says "Reading it…" meanwhile); no model or no answer: the rule\'s lean', async () => {
  let release: (k: 'one' | 'many' | undefined) => void = () => undefined;
  const calls: string[] = [];
  const s = make({ shape: (text) => (calls.push(text), new Promise((r) => (release = r))) });
  await s.surface.handle({ act: 'po-new-batch' });
  const clear = '- Checkout button does nothing on Safari 17\n- Discount code accepted twice';
  await s.surface.handle({ act: 'po-batch', data: 'src-draft', text: clear });
  assert.equal(calls.length, 0, 'a plain list needs no model');
  const unsure = 'Guest basket is kept for 7 days\nGuest basket is restored on return';
  const run = s.surface.handle({ act: 'po-batch', data: 'src-draft', text: unsure });
  await new Promise((r) => setTimeout(r, 0));
  assert.match(flat(html(s)), /data-data="src-draft"[^>]*aria-busy="true"><i class="spin" aria-hidden="true"><\/i> Reading it…<\/button>/);
  await s.surface.handle({ act: 'po-batch', data: 'src-draft', text: unsure });
  assert.equal(calls.length, 1, 'a second click while it reads starts nothing');
  release('many');
  await run;
  assert.match(flat(html(s)), /J\.O\.B\.S reads it · with the model<\/span><\/p><p class="dq">This looks like 2 tickets</);
  const none = make({ shape: async () => undefined });
  await none.surface.handle({ act: 'po-new-batch' });
  await none.surface.handle({ act: 'po-batch', data: 'src-draft', text: unsure });
  assert.match(flat(html(none)), /reads it<\/span><\/p><p class="dq">This looks like one ticket</, 'the lean of two lines about the same thing');
  const src = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  assert.match(src, /if \(f === 'batch-source'\) \{ const dc = document\.querySelector\('\[data-src-decision\]'\); if \(dc\) \{ dc\.remove\(\);/, 'the text changed: its reading goes');
});

test('A ticket row opens into the single page\'s sections (one row at a time, kept across redraws); a template click and its typing are that ticket\'s; Details says "Same as the batch"', async () => {
  const s = await opened(['One thing broke', 'Another thing broke']);
  await batchAct(s, 'type', 'Story', undefined, openIds(s));
  assert.doesNotMatch(html(s), /data-po-template/, 'rows start closed');
  await batchAct(s, 'row', 'Ticket #2');
  let h = flat(html(s));
  assert.match(h, /data-key="po-brow-Ticket #2" data-brow open><summary>[\s\S]*data-po-template/);
  for (const sec of ['title', 'what', 'why', 'accs', 'edgeCases', 'classification']) assert.match(h, new RegExp(`data-key="po-sec-${sec}"`), sec);
  assert.match(h, /aria-label="Type of Ticket #2"><button type="button" class="on" aria-pressed="true" data-act="po-batch" data-data="row-type" data-id="Ticket #2:Story">Story</, 'the type as one segmented control');
  assert.match(h, /data-data="pick-open" data-id="epic"[\s\S]*?<span class="ph">Same as the batch<\/span>/, 'Details: the batch\'s values by default');
  // the open row's template clicks go to its ticket, not to the batch
  await s.surface.handle({ act: 'po-draft', data: 'pick-priority', id: 'High' });
  assert.equal(s.rig.store.get('Ticket #2')!.classification.priority?.value, 'High');
  await s.surface.handle({ act: 'po-draft', data: 'acc-add', text: 'Given a code, when it is used twice, then the second is refused.' });
  assert.equal(s.rig.store.get('Ticket #2')!.accs.length, 1);
  await s.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost.' });
  s.surface.handle({ act: 'po-draft-flush' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(s.rig.store.get('Ticket #2')!.why, 'Orders are lost.');
  assert.match(flat(html(s)), /data-key="po-brow-Ticket #2" data-brow open>/, 'still open after the redraws');
  assert.equal(s.rig.store.get('Ticket #1')!.accs.length, 0, 'the other ticket is untouched');
  assert.equal(s.rig.book.get('Batch #1')!.shared.epic, undefined, 'the batch\'s shared values are untouched');
  // one row at a time; a second click closes it
  await batchAct(s, 'row', 'Ticket #1');
  h = html(s);
  assert.equal([...h.matchAll(/data-brow open>/g)].length, 1);
  await batchAct(s, 'row', 'Ticket #1');
  assert.doesNotMatch(html(s), /data-brow open>/);
  const src = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  assert.match(src, /closest\('details\[data-brow\] > summary'\)[\s\S]*?e\.preventDefault\(\);\s*post\(\{ type: 'act', act: 'po-batch', data: 'row', id:/, 'the page sends the row click; the host opens it');
  assert.match(src, /!\(k \|\| ''\)\.startsWith\('po-brow-'\)/, 'and a redraw does not reopen the old one');
});

test('What\'s left for a batch: what blocks which tickets, one action per row (Answer puts that question on the card), Shared by all under it; Create tickets says "Creating…" and stops however it ends', async () => {
  const s = await opened();
  let h = flat(html(s));
  const panel = h.match(/<aside class="card wb-side cleft"[\s\S]*?<\/aside>/)?.[0] ?? '';
  assert.match(panel, /<h2 class="ctitle">What's left<\/h2><p class="csum" role="status"><i class="dot tone-yellow" aria-hidden="true"><\/i><span>3 things left before you can create<\/span>/);
  assert.deepEqual([...panel.matchAll(/data-help="([a-z]+)"/g)].map((m) => m[1]), ['type', 'maybe', 'why']);
  assert.match(panel, /data-help="type"[\s\S]*?For 6 tickets\./);
  assert.match(panel, /data-help="why"[\s\S]*?Blocks 6 tickets\.[\s\S]*?data-data="ask" data-id="why">Answer</);
  assert.match(panel, /<p class="ctitle">Shared by all 6<\/p>/);
  await batchAct(s, 'ask', 'why');
  h = flat(html(s));
  assert.match(h, /Needs you · Why<\/span><\/p><p class="dq">Why are these 6 tickets needed\?/, 'the question picked in the panel is on the card');
  // Create tickets runs once, spins, and stops spinning however it ends
  const t = await opened(['One thing broke', 'Another thing broke']);
  await ready(t);
  const real = t.rig.create.invoke.bind(t.rig.create);
  let open: () => void = () => undefined;
  t.rig.create.invoke = (async (id: string, params: never, call: never) => {
    if (id === 'createBatch') await new Promise<void>((r) => (open = r));
    if (id === 'createBatch') throw new Error('The window reloaded.');
    return real(id, params, call);
  }) as typeof t.rig.create.invoke;
  const run = batchAct(t, 'create-all').catch(() => undefined);
  await new Promise((r) => setTimeout(r, 0));
  assert.match(flat(html(t)), /data-data="create-all" disabled aria-disabled="true" title="It is running now\." aria-busy="true"><i class="spin" aria-hidden="true"><\/i> Creating…<\/button>/);
  await batchAct(t, 'create-all');
  open();
  await run;
  assert.doesNotMatch(flat(html(t)), /aria-busy="true"/, 'thrown: nothing spins');
  assert.match(flat(html(t)), />Create tickets \(2\)</);
});

test('A row\'s type and state: the type is plain text, shown once chosen (the Type control selects nothing before); a Gap is a real button to its question; Ready is a plain pill', async () => {
  const s = await opened(['One thing broke', 'Another thing broke']);
  await batchAct(s, 'row', 'Ticket #1');
  let h = flat(html(s));
  assert.match(h, /Type not chosen yet/);
  assert.match(h, /aria-label="Type of Ticket #1: not chosen yet">(<button type="button" aria-pressed="false"[^>]*>(Story|Defect|Task)<\/button>){3}<\/span>/, 'no segment selected while the row says it is not chosen');
  assert.doesNotMatch(h.match(/po-brow-Ticket #1[\s\S]*?<\/summary>/)![0], /class="rtype"|class="chip/, 'no type shown before it is chosen');
  assert.match(h, /<button type="button" class="pill pillbtn tone-yellow" data-act="po-batch" data-data="ask" data-id="type" data-po-goto="batch-ask" title="Answer what it lacks: Type not chosen yet">Gap<\/button>/);
  await batchAct(s, 'row-type', 'Ticket #1:Defect');
  h = flat(html(s));
  const row = h.match(/po-brow-Ticket #1[\s\S]*?<\/summary>/)![0];
  assert.doesNotMatch(row, /Type not chosen yet/, 'chosen for this ticket: the header agrees');
  assert.match(row, /<span class="rtype">Defect<\/span>/);
  assert.match(h, /aria-label="Type of Ticket #1"><button type="button" aria-pressed="false"[^>]*>Story<\/button><button type="button" class="on" aria-pressed="true"[^>]*>Defect</);
  assert.match(h, /data-help="type"[\s\S]*?For 1 ticket\./, 'the type question is left for the other ticket only');
  const css = readFileSync(join(__dirname, '..', 'cockpit', 'css.ts'), 'utf8');
  assert.match(css, /\.brow > summary \.rtype \{[^}]*color: var\(--dim\); \}/);
  assert.match(css, /\.pill\.pillbtn \{ cursor: pointer;/);
});

test('The shared picker opens as an overlay: no spacer grows the panel or the section, and the page script fixes the open list at its box', async () => {
  const s = await opened(['One thing broke', 'Another thing broke']);
  await batchAct(s, 'pick-open', 'epic');
  const h = html(s);
  assert.match(h, /<div class="bshared">[\s\S]*?class="pick open[ "][\s\S]*?<div class="menu" role="listbox"/);
  assert.doesNotMatch(h, /<div style="height: \d+px"><\/div>/, 'nothing is added to the flow for the open list');
  const src = readFileSync(join(__dirname, '..', '..', 'cockpit', 'render.ts'), 'utf8');
  assert.match(src, /function floatMenu\(mn\) \{[\s\S]*?mn\.style\.position = 'fixed';[\s\S]*?const up = below < want && above > below;[\s\S]*?mn\.style\.maxHeight = maxH \+ 'px';/);
  assert.match(src, /if \(r\.bottom < top \|\| r\.top > bottom\) \{[^}]*pickClose\(f\);/, 'closed when its box scrolls out of view');
  assert.match(src, /document\.addEventListener\('scroll', floatAll, true\);\s*window\.addEventListener\('resize', floatAll\);/);
  assert.match(src, /mn\.hidden = false; b\.classList\.add\('open'\); b\.setAttribute\('aria-expanded', 'true'\);\s*floatMenu\(mn\);/, 'the page-opened lists (Classification) too');
  assert.match(readFileSync(join(__dirname, '..', 'cockpit', 'css.ts'), 'utf8'), /\.u-rel > \.menu\.float \{ z-index: 60; overflow-y: auto;/);
});
