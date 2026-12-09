// "Update this ticket from a draft". A Create template opened from an UNFINISHED ticket (newTicket with fromKey) must UPDATE that ticket through the one writer
// (`updateTicket`): consent, a fresh read of the description right before the write, the provenance marker's run id, and never an autonomy switch's act. The old path (a draft
// with no `updates`) creates a NEW ticket, and one test shows both from the same draft.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JiraApiError } from '../../jira/errors.js';
import { FakeJira, restIssue } from '../../jira/fakeJira.js';
import { JiraPoWriter } from '../actions/jiraWriter.js';
import { consentFor } from '../actions/registry.js';
import type { PoWriteOp } from '../actions/types.js';
import { createRig, type CreateRig } from './fakes.js';

const panel = { origin: 'panel' as const };

async function complete(rig: CreateRig, params: Record<string, unknown>): Promise<string> {
  const r = await rig.create.invoke('newTicket', { project: 'SHOP', ...params }, { origin: 'tool' });
  assert.ok(r.ok, r.message);
  const id = String(r.ok && r.data?.draftId);
  const go = async (a: string, p: Record<string, unknown>) => assert.ok((await rig.create.invoke(a, { draftId: id, ...p }, panel)).ok, a);
  await go('fillSection', { section: 'what', text: 'Guests keep their basket for 7 days.' });
  await go('fillSection', { section: 'why', text: 'Guests lose the basket and leave.' });
  await go('confirmWhatWhy', {});
  await go('fillSection', { section: 'title', text: 'Keep a guest basket for 7 days' });
  await go('addItem', { section: 'edgeCases', text: 'A guest signs in.' });
  await go('markEdgeCase', { number: '1', state: 'inconclusive' });
  await go('addItem', { section: 'accs', text: 'Given a guest, when they return, then the basket is the same.' });
  await go('classify', { field: 'priority', values: ['High'] });
  return id;
}

async function createIt(rig: CreateRig, id: string) {
  const ask = rig.create.confirmationFor('createDraft', { draftId: id }) as { text: string };
  return { ask, r: await rig.create.invoke('createDraft', { draftId: id }, { origin: 'panel', consent: consentFor('panel-click', ask.text) }) };
}

test('a draft opened from an existing ticket UPDATES it: one updateTicket write on that ticket, no createTicket, and the draft ends as that ticket', async () => {
  const rig = createRig();
  const id = await complete(rig, { fromKey: 'SHOP-12' });
  assert.equal(rig.store.get(id)!.updates, 'SHOP-12');
  const { ask, r } = await createIt(rig, id);
  assert.match(ask.text, /^Update SHOP-12 from Ticket #\d+/);
  assert.match(ask.text, /no new ticket is made/);
  assert.ok(r.ok, r.message);
  assert.equal(rig.writes.length, 1);
  const op = rig.writes[0]!.op;
  assert.equal(op.kind, 'updateTicket');
  assert.equal(op.key, 'SHOP-12');
  assert.equal(rig.writes.filter((w) => w.op.kind === 'createTicket').length, 0);
  assert.equal(rig.store.get(id)!.createdKey, 'SHOP-12');
  assert.match(r.message, /updated/);
  assert.match(r.message, /no new ticket made/);
});

test('the OLD path would have created a NEW ticket: the same draft without fromKey writes createTicket, never updateTicket', async () => {
  const rig = createRig();
  const id = await complete(rig, {});
  const { r } = await createIt(rig, id);
  assert.ok(r.ok, r.message);
  assert.equal(rig.writes.length, 1);
  assert.equal(rig.writes[0]!.op.kind, 'createTicket');
  assert.match(rig.store.get(id)!.createdKey ?? '', /^SHOP-1\d\d$/, 'a brand new key, not the unfinished ticket');
});

test('fromKey must be a ticket key', async () => {
  const rig = createRig();
  const r = await rig.create.invoke('newTicket', { project: 'SHOP', fromKey: 'not a key' }, { origin: 'tool' });
  assert.equal(r.ok, false);
});

// ---- the writer ---------------------------------------------------------------------------------------------------------------

const UPDATE: Extract<PoWriteOp, { kind: 'updateTicket' }> = {
  kind: 'updateTicket',
  key: 'SHOP-12',
  draftId: 'Ticket #3',
  summary: 'Keep a guest basket for 7 days',
  description: 'Guests keep their basket.\n\n## Why\nOrders are lost.\n',
  criteria: ['Given a guest, then the basket stays.'],
};
const yes = consentFor('panel-click', 'Update SHOP-12 from Ticket #3');

function writerOver(description: string) {
  const jira = new FakeJira({ issues: { 'SHOP-12': restIssue('SHOP-12', { description }) } });
  const log: string[] = [];
  const writer = new JiraPoWriter({ jira, runId: () => 'po-act-test', log: { record: async (e) => void log.push(`${e.op}:${e.event}`) } });
  return { jira, writer, log };
}

test('the writer reads the description FRESH right before it writes, then edits summary and description with the run id (the marker) and touches nothing else', async () => {
  const { jira, writer } = writerOver('old text');
  const out = await writer.apply(UPDATE, yes);
  assert.equal(out.kind, 'written');
  const order = jira.calls.map((c) => c.op).filter((o) => o === 'issue' || o === 'editIssue');
  assert.deepEqual(order, ['issue', 'editIssue'], 'read, then write');
  const edit = jira.of('editIssue')[0]!.args as unknown as { summary: string; description: string; runId: string };
  assert.equal(edit.runId, 'po-act-test');
  assert.equal(edit.summary, UPDATE.summary);
  assert.match(edit.description, /## Acceptance Criteria\n- Given a guest, then the basket stays\./);
  assert.deepEqual(jira.writes().map((c) => c.op), ['editIssue'], 'no create, no label, no transition');
});

test('no consent text: refused, nothing written; an autonomy switch may never update a ticket', async () => {
  const a = writerOver('x');
  assert.equal((await a.writer.apply(UPDATE, { ...yes, text: '  ' })).kind, 'refused');
  assert.equal(a.jira.writes().length, 0);
  const b = writerOver('x');
  const out = await b.writer.apply(UPDATE, consentFor('autonomy', 'Update SHOP-12 from Ticket #3'));
  assert.equal(out.kind, 'refused');
  assert.equal(b.jira.writes().length, 0);
});

test('when the ticket was edited since the draft was opened (basedOn differs on the FRESH read), nothing is written; unchanged, it is written', async () => {
  const changed = writerOver('Someone typed this a minute ago.');
  const out = await changed.writer.apply({ ...UPDATE, basedOn: 'What the draft was opened from' }, yes);
  assert.equal(out.kind, 'refused');
  assert.match(out.kind === 'refused' ? out.reason : '', /changed in Jira/);
  assert.equal(changed.jira.writes().length, 0);
  const same = writerOver('What the draft  was opened from\n');
  assert.equal((await same.writer.apply({ ...UPDATE, basedOn: 'What the draft was opened from' }, yes)).kind, 'written');
});

test('a PO Research section the ticket already has is kept, not dropped by the update', async () => {
  const { jira, writer } = writerOver('Old.\n\n## PO Research\n- Finding one.\n');
  assert.equal((await writer.apply(UPDATE, yes)).kind, 'written');
  const edit = jira.of('editIssue')[0]!.args as unknown as { description: string };
  assert.match(edit.description, /## PO Research\n- Finding one\./);
  assert.match(edit.description, /Guests keep their basket\./);
});

// ---- the site keeps its criteria in the Okapya checklist (Alpha: "Acceptance Criteria Checklist"; "Acceptance Criteria (old)" is retired) ----------

const CHECKLIST_SITE = [
  { id: 'customfield_10202', name: 'Acceptance Criteria (old)', custom: true, type: 'string' },
  { id: 'customfield_11100', name: 'Acceptance Criteria Checklist', custom: true, type: 'array', plugin: 'com.okapya.jira.checklist:checklist' },
];

function checklistWriter(items: unknown[], fail?: Error) {
  const jira = new FakeJira({ fields: CHECKLIST_SITE, issues: { 'SHOP-12': restIssue('SHOP-12', { description: 'old text', customfield_11100: items }) }, ...(fail ? { fail: { updateFields: fail } } : {}) });
  return { jira, writer: new JiraPoWriter({ jira, runId: () => 'po-act-test' }) };
}

test('with a checklist field the criteria go to the checklist (an unchanged item keeps its tick) and the description has no criteria section', async () => {
  const { jira, writer } = checklistWriter([
    { name: 'Given a guest, then the basket  stays.', checked: true, mandatory: true, id: 2, rank: 0, isHeader: false },
    { name: 'A criterion that is gone', checked: true, mandatory: true, id: 3, rank: 1, isHeader: false },
  ]);
  const out = await writer.apply({ ...UPDATE, criteria: ['Given a guest, then the basket stays.', 'A new criterion'] }, yes);
  assert.equal(out.kind, 'written');
  assert.match(out.kind === 'written' ? out.summary : '', /Acceptance Criteria Checklist/);
  assert.deepEqual(jira.of('issue')[0]!.args.fields, ['description', 'customfield_11100'], 'the checklist is read fresh with the description');
  const set = (jira.of('updateFields')[0]!.args.change as { set: Record<string, unknown> }).set;
  assert.deepEqual(set, {
    customfield_11100: [
      { name: 'Given a guest, then the basket stays.', checked: true, mandatory: true, rank: 0 },
      { name: 'A new criterion', checked: false, mandatory: true, rank: 1 },
    ],
  });
  const edit = jira.of('editIssue')[0]!.args as unknown as { description: string };
  assert.doesNotMatch(edit.description, /Acceptance Criteria/);
  assert.deepEqual(jira.of('updateFields').map((c) => Object.keys((c.args.change as { set: object }).set)), [['customfield_11100']], 'the (old) field is never written');
});

test('Jira refuses the checklist write: the criteria go in the description, as before', async () => {
  const { jira, writer } = checklistWriter([], new JiraApiError(400, { errors: { customfield_11100: 'not on the screen' } }, 'update'));
  assert.equal((await writer.apply(UPDATE, yes)).kind, 'written');
  const edit = jira.of('editIssue')[0]!.args as unknown as { description: string };
  assert.match(edit.description, /## Acceptance Criteria\n- Given a guest, then the basket stays\./);
});

test('Edit starts ONE draft pre-filled with the ticket\'s words (unconfirmed), its Create updates the ticket with the description it was opened from as the guard', async () => {
  const rig = createRig();
  const seed = {
    project: 'SHOP',
    title: 'Keep a guest basket',
    what: 'Guests keep their basket for 7 days.',
    why: 'Guests lose the basket and leave.',
    edge: [{ text: 'A guest signs in.', state: 'settled' }],
    accs: ['Given a guest, when they return, then the basket is the same.'],
    base: 'h2. What\nGuests keep their basket for 7 days.',
    priority: 'High',
    labels: ['po-check'],
    components: [],
  };
  const d = rig.service.startEdit('shop-12', seed);
  const stored = rig.store.get(d.id)!;
  assert.deepEqual([stored.updates, stored.updatesBase], ['SHOP-12', seed.base]);
  assert.deepEqual([stored.title, stored.what, stored.why], [seed.title, seed.what, seed.why]);
  assert.equal(stored.intentConfirmed, false, 'the person confirms What and Why again (they may re-frame them)');
  assert.deepEqual(stored.edgeCases.map((e) => [e.text, e.state]), [['A guest signs in.', 'settled']]);
  assert.deepEqual(stored.accs.map((a) => a.text), seed.accs);
  assert.equal(stored.classification.priority?.value, 'High');
  assert.equal(rig.service.startEdit('SHOP-12', { ...seed, title: 'other' }).id, d.id, 'a second Edit reopens the same draft');
  assert.equal(rig.service.editing('SHOP-12')?.id, d.id);
  const go = async (a: string, p: Record<string, unknown>) => assert.ok((await rig.create.invoke(a, { draftId: d.id, ...p }, panel)).ok, a);
  await go('confirmWhatWhy', {});
  const { r } = await createIt(rig, d.id);
  assert.ok(r.ok, r.message);
  const op = rig.writes[0]!.op as Extract<PoWriteOp, { kind: 'updateTicket' }>;
  assert.deepEqual([op.kind, op.key, op.basedOn], ['updateTicket', 'SHOP-12', seed.base]);
  assert.equal(rig.service.editing('SHOP-12'), undefined, 'done: the next Edit starts afresh from Jira');
});

test('The Create page of an Edit draft says Update <key>, not Create ticket', async () => {
  const { renderCreate } = await import('./render.js');
  const rig = createRig();
  const id = await complete(rig, { fromKey: 'SHOP-12' });
  const html = renderCreate({ draft: rig.store.get(id)!, lists: rig.lists.value });
  assert.match(html, />Update SHOP-12</);
  assert.doesNotMatch(html, />Create ticket</);
});
