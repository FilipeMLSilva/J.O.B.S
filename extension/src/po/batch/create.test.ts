// Creating a batch's tickets. Over the REAL registry and the ONE writer (po/actions/jiraWriter.ts) on a fake Jira that keeps a journal: Create selected / Create all /
// Create this one, each only after the person's yes for text that names the count and the tickets; ONE write at a time, in order; no automatic retry; idempotent per ticket AND per
// batch (the `batch-<n>` label, checked against the store and a fresh Jira read); a partial result; the batch closes when no draft is left; Discard asks first and deletes only local drafts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira, FakeJiraWire, restIssue } from '../../jira/fakeJira.js';
import type { JiraCreateInput } from '../../jira/types.js';
import { JiraPoWriter } from '../actions/jiraWriter.js';
import { consentFor, PoActionRegistry } from '../actions/registry.js';
import type { PoResult } from '../actions/types.js';
import { createRig, type CreateRig } from '../create/fakes.js';
import { batchLabelOf } from '../tracker/creations.js';

const FIELDS = [
  { id: 'customfield_10200', name: 'Acceptance Criteria', custom: true, type: 'string' },
  { id: 'customfield_10014', name: 'Epic Link', custom: true, type: 'any' },
];
const LINES = ['Checkout button does nothing on Safari 17', 'Discount code accepted twice', 'Price shows 0,00 for bundle items', 'Order email missing VAT line', 'Address autocomplete freezes the page', 'Checkout button does nothing on safari 17'];

interface World {
  rig: CreateRig;
  jira: FakeJira;
  registry: PoActionRegistry;
  ids: string[];
  made: { key: string; summary: string; labels: string[]; at: number }[];
  log: { event: string; key: string }[];
  /** Summaries whose create Jira refuses, and how many creates were in flight at once (must stay 1). */
  refuse: Set<string>;
  /** Every create attempt, refused ones included. */
  attempts: string[];
  inFlight: { now: number; max: number };
  mode: { value: 'po' | 'dev' };
}

async function world(over: { lines?: string[]; ready?: boolean } = {}): Promise<World> {
  const rig = createRig();
  const made: World['made'] = [];
  const refuse = new Set<string>();
  const attempts: string[] = [];
  const inFlight = { now: 0, max: 0 };
  const jira: FakeJira = new FakeJira({
    fields: FIELDS,
    search: (q) => {
      const m = /labels = "(batch-\d+)" AND summary ~ "([^"]*)"/.exec(q.jql);
      return m ? made.filter((x) => x.labels.includes(m[1]!) && x.summary === m[2]).map((x) => restIssue(x.key, { summary: x.summary })) : [];
    },
  });
  const real = jira.create.bind(jira);
  jira.create = async (input: JiraCreateInput, write) => {
    attempts.push(input.summary);
    inFlight.now += 1;
    inFlight.max = Math.max(inFlight.max, inFlight.now);
    try {
      await new Promise((r) => setTimeout(r, 2));
      if (refuse.has(input.summary)) throw new Error('Jira says: the field "components" is not on the create screen');
      const out = await real(input, write);
      const key = `SHOP-${300 + made.length}`;
      made.push({ key, summary: input.summary, labels: [...(input.meta?.labels ?? [])], at: made.length });
      return { ...out, key };
    } finally {
      inFlight.now -= 1;
    }
  };
  const log: World['log'] = [];
  const mode = { value: 'po' as 'po' | 'dev' };
  const writer = new JiraPoWriter({ jira, runId: () => 'po-act-test', gate: { mode: async () => mode.value, stopped: async () => false }, log: { record: async (e) => void log.push({ event: e.event, key: e.key }) } });
  const ports = { ...rig.ports, writer, gate: { mode: async () => mode.value, stopped: async () => false } };
  const registry = new PoActionRegistry(ports);
  const r = await rig.batches.start({ text: (over.lines ?? LINES).join('\n'), label: 'QA report' });
  assert.ok(r.ok, r.message);
  const ids = rig.store.itemsOf('Batch #1').map((t) => t.id);
  if (over.ready !== false) {
    rig.batches.setType('Batch #1', 'Defect');
    const open = rig.store.itemsOf('Batch #1').filter((t) => !t.batch?.mergedInto).map((t) => t.id);
    for (const f of ['where', 'steps', 'expected', 'actual']) assert.ok(rig.batches.answer('Batch #1', f, `${f} text`, open).ok);
  }
  return { rig, jira, registry, ids, made, log, refuse, attempts, inFlight, mode };
}

const yes = (w: World, id: string, params: Record<string, unknown>, via: 'panel-click' | 'tool-confirmation' = 'panel-click'): Promise<PoResult> => {
  const asked = w.registry.confirmationFor(id, params);
  assert.ok(asked.ok);
  return w.registry.invoke(id, params, { origin: via === 'panel-click' ? 'panel' : 'tool', consent: consentFor(via, (asked as { text: string }).text) });
};

test('the confirmation names the count and the tickets, and a yes for other tickets writes nothing', async () => {
  const w = await world();
  const params = { batchId: 'Batch #1', itemIds: [w.ids[0]!, w.ids[2]!] };
  const asked = w.registry.confirmationFor('createBatch', params);
  assert.ok(asked.ok);
  const text = (asked as { text: string }).text;
  assert.match(text, /Create 2 tickets of Batch #1 in the SHOP backlog, one at a time, each labelled batch-1/);
  assert.ok(text.includes(`${w.ids[0]} "Checkout button does nothing on Safari 17"`) && text.includes(`${w.ids[2]} "Price shows 0 00 for bundle items"`));
  const none = await w.registry.invoke('createBatch', params, { origin: 'panel' });
  assert.equal(none.ok, false);
  const other = await w.registry.invoke('createBatch', params, { origin: 'panel', consent: consentFor('panel-click', 'Create 5 tickets of Batch #1') });
  assert.equal(other.ok, false);
  assert.equal(w.jira.of('create').length, 0, 'nothing reached Jira before a yes for exactly this');
  const all = w.registry.confirmationFor('createBatch', { batchId: 'Batch #1' });
  assert.match((all as { text: string }).text, /Create 5 tickets of Batch #1/, 'Create all N: the repeat is not counted');
});

test('Create selected: exactly the ticked tickets, ONE write at a time in order, each labelled batch-1 with the shared Epic/Labels/Components; the rest stay drafts; the batch stays open', async () => {
  const w = await world();
  w.rig.batches.setShared('Batch #1', 'epic', ['SHOP-9'], 'Guest checkout');
  w.rig.batches.setShared('Batch #1', 'labels', ['qa-sprint-14', 'defect']);
  w.rig.batches.setShared('Batch #1', 'components', ['Checkout']);
  const r = await yes(w, 'createBatch', { batchId: 'Batch #1', itemIds: [w.ids[0]!, w.ids[1]!, w.ids[2]!] });
  assert.ok(r.ok, r.message);
  const creates = w.jira.of('create').map((c) => c.args as unknown as JiraCreateInput);
  assert.deepEqual(creates.map((c) => c.summary), ['Checkout button does nothing on Safari 17', 'Discount code accepted twice', 'Price shows 0 00 for bundle items'], 'in order');
  assert.equal(w.inFlight.max, 1, 'one write at a time');
  for (const c of creates) {
    assert.deepEqual(c.meta?.labels, ['qa-sprint-14', 'defect', 'refine-by-devs', 'batch-1']); // every created ticket carries Refine by Devs
    assert.deepEqual(c.meta?.components, ['Checkout']);
    assert.equal(c.rawFields?.customfield_10014, 'SHOP-9');
    assert.equal(c.issueType, 'Defect');
    assert.match(c.description, /## Steps to reproduce/);
  }
  const v = w.rig.batches.get('Batch #1')!;
  assert.equal(v.counts.created, 3);
  assert.equal(v.counts.ready, 2, 'the rest stay drafts');
  assert.equal(v.open, true);
  assert.equal(w.rig.creations.list().find((x) => x.number === 'Batch #1')!.status !== 'created', true, 'the batch stays on its tracker row');
  assert.equal(w.rig.store.get(w.ids[0]!)!.createdKey, 'SHOP-300');
  assert.deepEqual(w.jira.writes().map((c) => c.op), ['create', 'create', 'create'], 'only creates: no link, no transition, no comment, nothing closed or marked duplicate');
});

test('no automatic retry: a refused ticket is recorded with Jira\'s reason, the next one goes on, Create all leaves the refused one alone, and only the person retries it', async () => {
  const w = await world();
  w.refuse.add('Discount code accepted twice');
  const r = await yes(w, 'createBatch', { batchId: 'Batch #1' });
  assert.ok(r.ok, r.message);
  assert.match(r.message, /4 created.*1 refused.*Ticket #\d+: .*components/s);
  assert.equal(w.attempts.length, 5, 'five attempts, none repeated (the refused one was tried once)');
  const refused = w.rig.store.get(w.ids[1]!)!;
  assert.match(refused.refused ?? '', /components/);
  const v = w.rig.batches.get('Batch #1')!;
  assert.deepEqual([v.counts.created, v.counts.refused, v.open], [4, 1, true]);
  // Create all again: nothing is ready, the refused one is not retried by itself
  const again = await yes(w, 'createBatch', { batchId: 'Batch #1' }).catch((e) => e);
  assert.ok(again instanceof Error || !again.ok, 'nothing left to create by itself');
  assert.equal(w.attempts.length, 5);
  // the person retries that one
  w.refuse.clear();
  const one = await yes(w, 'createDraft', { draftId: w.ids[1]! });
  assert.ok(one.ok, one.message);
  assert.equal(w.attempts.length, 6);
  assert.equal(w.rig.batches.get('Batch #1')!.open, false, 'no draft is left');
});

test('idempotent per ticket: asking again for a created ticket answers the existing key and writes nothing', async () => {
  const w = await world();
  const r = await yes(w, 'createDraft', { draftId: w.ids[0]! });
  assert.ok(r.ok);
  const before = w.jira.of('create').length;
  const second = await yes(w, 'createDraft', { draftId: w.ids[0]! });
  assert.ok(second.ok);
  assert.match(second.message, /already in Jira as SHOP-300.*Nothing was written/);
  const sel = await yes(w, 'createBatch', { batchId: 'Batch #1', itemIds: [w.ids[0]!] });
  assert.equal(w.jira.of('create').length, before, 'not even a selected run creates it twice');
  assert.match(sel.ok ? sel.message : sel.message, /already created/);
});

test('idempotent per batch against a FRESH Jira read: a ticket of this batch already in Jira (another window, a lost store) is adopted, never written twice', async () => {
  const w = await world();
  // as if another window created it: it exists in Jira under batch-1, this store never heard of it
  w.made.push({ key: 'SHOP-777', summary: 'Discount code accepted twice', labels: ['batch-1'], at: 0 });
  const r = await yes(w, 'createDraft', { draftId: w.ids[1]! });
  assert.ok(r.ok, r.message);
  assert.equal(w.jira.of('create').length, 0, 'no create call: it was found');
  assert.equal(w.rig.store.get(w.ids[1]!)!.createdKey, 'SHOP-777');
  assert.ok(w.jira.of('search').some((c) => /labels = "batch-1"/.test(String(c.args.jql))), 'a fresh read was made');
  assert.ok(w.log.some((e) => e.event === 'adopted'));
  // the same summary under ANOTHER batch's label is a different ticket: it is created
  w.made.push({ key: 'SHOP-778', summary: 'Price shows 0,00 for bundle items', labels: ['batch-9'], at: 1 });
  const other = await yes(w, 'createDraft', { draftId: w.ids[2]! });
  assert.ok(other.ok);
  assert.equal(w.jira.of('create').length, 1);
});

test('when Jira cannot be asked whether the ticket exists, nothing is written for it (a duplicate is worse than a wait)', async () => {
  const w = await world();
  const real = w.jira.search.bind(w.jira);
  w.jira.search = async () => {
    throw new Error('HTTP 503');
  };
  const r = await yes(w, 'createBatch', { batchId: 'Batch #1', itemIds: [w.ids[0]!] });
  assert.match(r.message, /could not be asked|refused/i);
  assert.equal(w.jira.of('create').length, 0);
  assert.match(w.rig.store.get(w.ids[0]!)!.refused ?? '', /could not be asked whether/);
  w.jira.search = real;
});

test('the batch closes when no draft is left: every ticket created, dropped or merged; its tracker record is created, and Discard then has nothing to delete', async () => {
  const w = await world();
  w.rig.batches.drop(w.ids[4]!, true);
  const r = await yes(w, 'createBatch', { batchId: 'Batch #1' });
  assert.ok(r.ok, r.message);
  assert.equal(w.jira.of('create').length, 4, 'the dropped one and the repeat are not created');
  const v = w.rig.batches.get('Batch #1')!;
  assert.equal(v.open, false);
  assert.equal(w.rig.book.get('Batch #1')!.state, 'closed');
  assert.equal(w.rig.creations.list().find((x) => x.number === 'Batch #1')!.status, 'created');
  assert.deepEqual([v.counts.created, v.counts.dropped, v.counts.duplicate], [4, 1, 1]);
});

test('Discard batch asks first, deletes only the LOCAL drafts, and touches nothing in Jira; tickets already created stay', async () => {
  const w = await world();
  await yes(w, 'createDraft', { draftId: w.ids[0]! });
  const writesBefore = w.jira.writes().length;
  const call = { batchId: 'Batch #1' };
  const noYes = await w.registry.invoke('discardBatch', call, { origin: 'tool' });
  assert.equal(noYes.ok, false);
  assert.equal(w.rig.store.itemsOf('Batch #1').length, 6, 'nothing was deleted without the yes');
  const text = (w.registry.confirmationFor('discardBatch', call) as { text: string }).text;
  assert.match(text, /delete its 5 local drafts.*Nothing in Jira is touched.*1 ticket already created stay/);
  const done = await w.registry.invoke('discardBatch', call, { origin: 'tool', consent: consentFor('tool-confirmation', text) });
  assert.ok(done.ok, done.message);
  assert.deepEqual(w.rig.store.itemsOf('Batch #1').map((t) => t.createdKey), ['SHOP-300']);
  assert.equal(w.jira.writes().length, writesBefore, 'no Jira call');
  assert.equal(w.rig.book.get('Batch #1')!.state, 'discarded');
});

test('hardline 4: in Dev mode nothing is created and no batch is started', async () => {
  const w = await world();
  w.mode.value = 'dev';
  const r = await w.registry.invoke('createBatch', { batchId: 'Batch #1' }, { origin: 'panel', consent: consentFor('panel-click', (w.registry.confirmationFor('createBatch', { batchId: 'Batch #1' }) as { text: string }).text) });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.refusal, 'dev-mode');
  const start = await w.registry.invoke('newBatch', { text: 'One\nTwo' }, { origin: 'panel' });
  assert.equal(!start.ok && start.refusal, 'dev-mode');
  assert.equal(w.jira.of('create').length, 0);
  assert.equal(w.rig.book.all().length, 1, 'no second batch');
});

test('hardline 2 on the wire: the real client writes the create with the provenance marker and the batch-1 label, after the yes', async () => {
  const wire = new FakeJiraWire('SHOP-501');
  const rig = createRig();
  const writer = new JiraPoWriter({ jira: wire.client(), runId: () => 'po-act-wire', gate: { mode: async () => 'po', stopped: async () => false }, log: { record: async () => undefined } });
  const registry = new PoActionRegistry({ ...rig.ports, writer });
  await rig.batches.start({ text: 'Footer link "Returns" is a 404\nGift card balance not updated' });
  const ids = rig.store.itemsOf('Batch #1').map((t) => t.id);
  rig.batches.setType('Batch #1', 'Defect');
  for (const f of ['where', 'steps', 'expected', 'actual']) assert.ok(rig.batches.answer('Batch #1', f, `${f} text`, ids).ok);
  assert.equal(wire.writes.length, 0, 'nothing before the click');
  const params = { batchId: 'Batch #1', itemIds: [ids[0]!] };
  const text = (registry.confirmationFor('createBatch', params) as { text: string }).text;
  const r = await registry.invoke('createBatch', params, { origin: 'panel', consent: consentFor('panel-click', text) });
  assert.ok(r.ok, r.message);
  const posts = wire.writes.filter((x) => x.method === 'POST' && /\/issue$/.test(x.url));
  assert.equal(posts.length, 1);
  const fields = posts[0]!.body.fields as Record<string, unknown>;
  assert.match(String(fields.description), /Written by J\.O\.B\.S/);
  assert.deepEqual((fields.labels as string[]).filter((l) => l.startsWith('batch-')), [batchLabelOf('Batch #1')]);
  assert.deepEqual(fields.issuetype, { name: 'Defect' });
  assert.ok(wire.requests.some((q) => q.method === 'GET' && /search/.test(q.url) && /batch-1/.test(decodeURIComponent(q.url))), 'the fresh read came first');
});

// ---- a refusal that names a field offers the fix, not only Retry ----------------------------------------------------------------------------

import { fieldNamedIn } from '../create/refusal.js';
import { renderBatch } from './render.js';

test('M0b: fieldNamedIn reads the field Jira names, and says nothing for a refusal that names none', () => {
  assert.equal(fieldNamedIn('The field Severity is not available for defects in the Checkout component.'), 'Severity');
  assert.equal(fieldNamedIn("Field 'priority' cannot be set. It is not on the appropriate screen"), 'Priority');
  assert.equal(fieldNamedIn('Jira is not reachable (timeout)'), undefined);
  assert.equal(fieldNamedIn(undefined), undefined);
});

test('M0b: Jira refuses a field -> the card leads with "Create without Severity", then Retry; the click creates it once, with the field left out and its text kept in the description', async () => {
  const w = await world();
  const real = w.jira.create.bind(w.jira);
  const sent: { summary: string; description: string }[] = [];
  w.jira.create = async (input, write) => {
    sent.push({ summary: input.summary, description: input.description });
    if (input.summary === 'Discount code accepted twice' && !/## Created without Severity/.test(input.description)) throw new Error('The field Severity is not available for defects in the Checkout component.');
    return real(input, write);
  };
  const first = await yes(w, 'createDraft', { draftId: w.ids[1]! });
  assert.equal((((first as { data?: { refused?: unknown[] } }).data?.refused) ?? []).length, 1, 'Jira refused it');
  const data = w.rig.batches.get('Batch #1')!;
  const html = renderBatch({ data, selected: new Set() });
  const card = html.slice(html.indexOf('Jira refused'));
  assert.ok(card.indexOf('Create without Severity') > 0, 'the fix is offered');
  assert.ok(card.indexOf('Create without Severity') < card.indexOf('>Try again<'), 'and leads: it comes before Try again');
  assert.match(card, /data-data="create-one-without"[^>]*data-id="[^"]*:Severity"|data-id="[^"]*:Severity"[^>]*data-data="create-one-without"/);
  // a plain Retry would fail the same way: nothing is created by it
  assert.equal(w.made.length, 0, 'nothing was created by the refusal');
  // the person's click with their yes
  const done = await yes(w, 'createDraft', { draftId: w.ids[1]!, without: 'Severity' });
  assert.ok(done.ok, done.message);
  const last = sent[sent.length - 1]!;
  assert.match(last.description, /## Created without Severity/);
  assert.match(last.description, /## Steps to reproduce\nsteps text/, 'the text the draft held is still there');
  assert.equal(w.rig.store.get(w.ids[1]!)!.status, 'created');
});

test('M0b: a refusal that names no field offers only Retry', async () => {
  const w = await world();
  w.refuse.add('Discount code accepted twice'); // its message names the "components" field... use a message with no field
  w.rig.store.markRefused(w.ids[1]!, 'Jira did not answer in time.');
  const html = renderBatch({ data: w.rig.batches.get('Batch #1')!, selected: new Set() });
  assert.ok(!/Create without/.test(html));
  assert.match(html, />Try again</);
});

test('M0b: the writer leaves out a refused system field, says so in the description, and sends the rest', async () => {
  const w = await world();
  const seen: { description: string; meta: unknown }[] = [];
  const real = w.jira.create.bind(w.jira);
  w.jira.create = async (input, write) => (seen.push({ description: input.description, meta: input.meta }), real(input, write));
  const r = await yes(w, 'createDraft', { draftId: w.ids[0]!, without: 'Priority' });
  assert.ok(r.ok, r.message);
  assert.match(seen[0]!.description, /## Created without Priority/);
  assert.equal((seen[0]!.meta as { priority?: string } | undefined)?.priority, undefined);
});

test('M0b: an open ticket row has the same pickers as Shared by all (search, choose several, New label), not comma separated text boxes', async () => {
  const w = await world();
  const lists = { epics: [{ key: 'SHOP-9', summary: 'Guest checkout' }], labels: ['qa-sprint-14', 'checkout'], components: ['Checkout', 'Basket'], priorities: ['High'], problems: [] };
  const data = w.rig.batches.get('Batch #1')!;
  const html = renderBatch({ data, selected: new Set(), lists: lists as never, rowOpen: `${w.ids[0]}:labels`, expanded: w.ids[0]! });
  assert.ok(!/comma separated/.test(html), 'no comma separated text boxes');
  assert.ok(!/data-po-field="bf:[^"]*:(labels|components|epic)"/.test(html));
  assert.match(html, /Labels for this ticket/);
  assert.match(html, /Components for this ticket/);
  assert.match(html, new RegExp(`data-data="row-pick-labels" data-id="${w.ids[0]!.replace('#', '\#')}:checkout"`));
  assert.match(html, /placeholder="Search labels"/);
  assert.match(html, new RegExp(`data-data="row-adding" data-id="${w.ids[0]!.replace('#', '\#')}"`), 'New label... opens the adder of this ticket');
  assert.ok(!/data-data="pick-labels"/.test(html.slice(html.indexOf('Labels for this ticket'))), 'the menu of a row never changes the batch');
});

test('M0b / 2.5.4: "Shared by all" is in the What\'s left panel (which stacks above the rows below 900 px); a row title stays on one line with its full text as a tooltip', async () => {
  const w = await world();
  const html = renderBatch({ data: w.rig.batches.get('Batch #1')!, selected: new Set() });
  assert.match(html, /<aside class="card wb-side cleft"[\s\S]*<div class="bshared">[\s\S]*<\/aside><div class="cmain">/);
  assert.match(html, /<div class="bshared">[\s\S]*?data-act="po-batch" data-data="pick-open" data-id="epic"/, 'the batch\'s own pickers are its own act, never the open row\'s');
  const { PO_CSS: src } = await import('../cockpit/css.js');
  const { WATCH_CSS } = await import('../boards/render.js');
  assert.match(WATCH_CSS, /@media \(max-width: 900px\) \{ \.wb-body \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(src, /\.brow > summary \.gs \{[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis/);
  assert.match(html, /<span class="gs" title="[^"]+">/);
});
