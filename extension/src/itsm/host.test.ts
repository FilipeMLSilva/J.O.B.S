// The ITSM host over the real client and the in-memory ServiceNow: the focus data of a bare ticket, the consent-card routing, the one button
// (Assign to me, then Triage with the context gathered by code, "Triage started" in Activity), and ServiceNow link opening.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue, type QueueItem } from '../queue/states.js';
import type { FakeRow } from '../servicenow/fakeSnow.js';
import { ItsmActivity, memoryActivityStore } from './activity.js';
import { ItsmHost } from './host.js';
import { ItsmLinks, memoryLinkStore } from './links.js';
import { readItsm } from './read.js';
import { makeSnow, sid } from './testKit.js';
import type { ItsmSnapshot } from './types.js';
import { PO_ITSM_READ_ONLY, type ItsmStorySeed } from './createStory.js';
import { itsmPoActionsFor } from './focusInput.js';

const NOW = Date.UTC(2026, 10, 16, 14, 30);

async function rig(o: { client?: boolean; po?: boolean } = {}) {
  const made = makeSnow();
  made.fake.tables.incident = made.fake.tables.task;
  const snap: ItsmSnapshot = await readItsm(made.snow, { now: () => NOW });
  const queue = buildQueue({ now: NOW, me: { github: 'alice', jira: 'alice' }, itsm: { records: snap.records } });
  const links = new ItsmLinks(memoryLinkStore(), () => NOW);
  const activity = new ItsmActivity(memoryActivityStore());
  const calls = { chats: [] as { number: string; query: string }[], urls: [] as string[], toasts: [] as string[], said: [] as (string | undefined)[], refreshed: 0, changed: 0 };
  let chatOpen = false;
  const mode = { po: o.po === true };
  const stories: ({ jira: string } | { seed: ItsmStorySeed })[] = [];
  const host = new ItsmHost({
    readOnly: () => mode.po,
    story: async (req) => (stories.push(req), { ok: true }),
    client: () => (o.client === false ? undefined : made.snow),
    snapshot: () => snap,
    links,
    activity,
    openChat: async (number, query) => (calls.chats.push({ number, query }), (chatOpen = true), { ok: true }),
    focusChat: async () => chatOpen,
    openUrl: (u) => void calls.urls.push(u),
    toast: (t) => void calls.toasts.push(t),
    say: (t) => void calls.said.push(t),
    refresh: () => void calls.refreshed++,
    changed: () => void calls.changed++,
    trace: () => undefined,
    now: () => NOW,
  });
  const item = (number: string): QueueItem => queue.items.find((i) => i.id === `itsm:${number}`)!;
  const row = (number: string): FakeRow => (made.fake.tables.task as FakeRow[]).find((r) => r.number === number)!;
  return { ...made, host, links, activity, calls, item, row, snap, mode, stories };
}

test('a bare ITSM item gets its story, its one button and its ITSM input; a ticket with a counterpart keeps the Jira ticket\'s', async () => {
  const r = await rig();
  r.row('INC0000001').description = 'Card payments time out after 30 s.';
  const f = r.host.focusFor(r.item('INC0000001'))!;
  assert.equal(f.itsm.bare, true);
  assert.equal(f.start!.label, 'Triage');
  assert.equal(f.story!.type, 'Incident');
  await r.host.loadDetail('INC0000001');
  assert.match(r.host.focusFor(r.item('INC0000001'))!.story!.description, /Card payments time out after 30 s\./);
  const unassigned = r.host.focusFor(r.item('INC0000002'))!;
  assert.equal(unassigned.start!.label, 'Assign to me');
  const withJira = buildQueue({ now: NOW, me: { github: 'alice', jira: 'alice' }, tickets: [{ key: 'ABC-1', summary: 'x', status: 'In Progress', assignee: 'alice' }], itsm: { records: r.snap.records, links: { INC0000001: { jira: 'ABC-1' } } } }).items.find((i) => i.id === 'itsm:INC0000001')!;
  const g = r.host.focusFor(withJira)!;
  assert.equal(g.itsm.bare, false);
  assert.equal(g.story, undefined, 'the Jira ticket\'s story is the panel\'s');
  assert.equal(g.start, undefined, 'the shipped Start control is the panel\'s');
});

test('the journal is read for the Activity and the ticket is read again only when it changed', async () => {
  const r = await rig();
  (r.fake.tables.sys_journal_field ??= []).push({ sys_id: sid(300), element_id: sid(1), element: 'comments', value: 'Customer says it still fails', sys_created_by: 'bob', sys_created_on: '2026-11-16 13:00:00' });
  await r.host.loadDetail('INC0000001');
  const reads = r.fake.requests.length;
  await r.host.loadDetail('INC0000001');
  assert.equal(r.fake.requests.length, reads, 'same modification count: no second read');
  assert.ok(r.host.focusFor(r.item('INC0000001'))!.itsm.activity.some((e) => /Customer says it still fails/.test(e.text)));
});

test('a comment: the button opens a card and writes NOTHING; only the confirm writes, once, verified', async () => {
  const r = await rig();
  const item = r.item('INC0000001');
  assert.equal(await r.host.act('itsm-comment', undefined, undefined, item), true);
  assert.deepEqual(r.fake.writes(), []);
  assert.ok(r.host.focusFor(item)!.itsm.decision, 'the card is the focus decision');
  await r.host.act('itsm-confirm', undefined, 'Please retry with another card.', item);
  assert.equal(r.fake.writes().length, 1);
  assert.equal(r.row('INC0000001').sys_mod_count, '2');
  assert.equal(r.host.focusFor(item)!.itsm.decision, undefined, 'the card closed');
  assert.ok(r.activity.of('INC0000001').some((l) => /You commented on INC0000001/.test(l.text)));
  assert.equal(r.calls.refreshed, 1, 'the instance is read again after a write');
});

test('cancel drops the card; a refused (spend) text keeps it with the reason and writes nothing', async () => {
  const r = await rig();
  const item = r.item('INC0000001');
  await r.host.act('itsm-worknote', undefined, undefined, item);
  await r.host.act('itsm-cancel', undefined, undefined, item);
  assert.equal(r.host.focusFor(item)!.itsm.decision, undefined);
  await r.host.act('itsm-worknote', undefined, undefined, item);
  await r.host.act('itsm-confirm', undefined, 'Estimate $6.40 · 16% of the $41.20 left', item);
  assert.deepEqual(r.fake.writes(), []);
  assert.match(r.host.focusFor(item)!.itsm.decision!.foot ?? '', /never puts what it spends/);
});

test('the one button: Assign to me writes (verified, Undo offered); Triage reads by code, opens "ITSM - <number>" and records Triage started', async () => {
  const r = await rig();
  const t2 = r.item('INC0000002');
  assert.equal((await r.host.startClick(t2, 'assign')).status, 'assigned');
  assert.equal(r.row('INC0000002').assigned_to !== undefined, true);
  assert.match(r.calls.toasts[0]!, /INC0000002 is yours/);
  const t1 = r.item('INC0000001');
  assert.equal((await r.host.startClick(t1, 'start')).status, 'triaged');
  assert.equal(r.calls.chats.length, 1);
  assert.equal(r.calls.chats[0]!.number, 'INC0000001');
  assert.match(r.calls.chats[0]!.query, /^ITSM - INC0000001: triage this ticket/);
  assert.match(r.calls.chats[0]!.query, /SLA clocks:/);
  assert.equal(r.links.get('INC0000001')?.triaged, true);
  assert.ok(r.activity.of('INC0000001').some((l) => l.text === 'Triage started'));
  assert.equal(r.host.focusFor(t1)!.start!.label, 'Triaged');
});

test('a Triage whose chat cannot open records nothing', async () => {
  const r = await rig();
  const calls: string[] = [];
  const h = new ItsmHost({
    client: () => r.snow,
    snapshot: () => r.snap,
    links: r.links,
    activity: r.activity,
    openChat: async () => ({ ok: false, message: 'VS Code refused' }),
    focusChat: async () => false,
    openUrl: () => undefined,
    toast: () => undefined,
    say: (t) => void calls.push(String(t)),
    refresh: () => undefined,
    changed: () => undefined,
    trace: () => undefined,
    now: () => NOW,
  });
  const out = await h.startClick(r.item('INC0000001'), 'start');
  assert.equal(out.status, 'error');
  assert.equal(r.links.get('INC0000001')?.triaged, undefined);
  assert.ok(!r.activity.of('INC0000001').some((l) => l.text === 'Triage started'));
});

test('ServiceNow opens the record\'s link; Open in chat focuses an existing chat before it opens a new one', async () => {
  const r = await rig();
  const item = r.item('INC0000001');
  await r.host.act('open-itsm', undefined, undefined, item);
  assert.match(r.calls.urls[0]!, /\/incident\.do\?sys_id=/);
  await r.host.openChat(item);
  assert.equal(r.calls.chats.length, 1, 'no chat yet: one is opened with the context');
  await r.host.openChat(item);
  assert.equal(r.calls.chats.length, 1, 'the chat exists now: it is focused, not opened again');
});

test('with no ServiceNow client there are no write actions on the focus, and nothing is written', async () => {
  const r = await rig({ client: false });
  const item = r.item('INC0000001');
  assert.deepEqual(r.host.focusFor(item)!.itsm.actions, []);
  await r.host.act('itsm-comment', undefined, undefined, item);
  await r.host.act('itsm-confirm', undefined, 'hello', item);
  assert.deepEqual(r.fake.writes(), []);
});

test('PO mode: ITSM is read-only: no write action, card or one button on the focus; Create story on an open ticket; ServiceNow stays', async () => {
  const r = await rig();
  const item = r.item('INC0000002');
  await r.host.act('itsm-worknote', undefined, undefined, item); // a card opened in Dev mode...
  r.mode.po = true;
  const f = r.host.focusFor(item)!;
  assert.deepEqual(f.itsm.actions.map((a) => a.id), ['itsm-create-story']);
  assert.equal(f.itsm.actions[0]!.label, 'Create story');
  assert.equal(f.itsm.decision, undefined, '...is not shown in PO mode');
  assert.equal(f.start, undefined, 'no Assign to me / Triage');
  assert.ok(f.story, 'the ticket is still read');
  for (const label of ['Resolved', 'Closed']) assert.deepEqual(itsmPoActionsFor({ state: { value: 'x', label } }), [], `a ${label.toLowerCase()} ticket offers nothing`);
  assert.equal(itsmPoActionsFor({ state: { value: '1', label: 'New' } }, 'draft')[0]!.label, 'Open story', 'a draft made from it is opened, not made twice');
  await r.host.act('open-itsm', undefined, undefined, item);
  assert.equal(r.calls.urls.length, 1, 'ServiceNow still opens');
});

test('PO mode refuses every ITSM write in one line, whatever the path: an act, the card\'s confirm, the one button, the agent\'s tool, autonomy', async () => {
  const r = await rig();
  const item = r.item('INC0000001');
  await r.host.act('itsm-comment', undefined, undefined, item);
  r.mode.po = true;
  for (const a of ['itsm-comment', 'itsm-worknote', 'itsm-state', 'itsm-resolve', 'itsm-assign', 'itsm-letgo', 'itsm-route', 'itsm-confirm']) {
    r.calls.said.length = 0;
    assert.equal(await r.host.act(a, 'defect', 'hello', item), true);
    assert.deepEqual(r.calls.said, [PO_ITSM_READ_ONLY], a);
  }
  const card = r.host.actions.cardOf('INC0000001')!;
  assert.equal((await r.host.actions.confirm(card.id, { text: 'hello' })).ok, false, 'the write itself refuses');
  assert.equal((await r.host.startClick(r.item('INC0000002'), 'assign')).status, 'error');
  assert.deepEqual(await r.host.writeConfirmed('comment', 'INC0000001', { text: 'hi' }), { ok: false, message: PO_ITSM_READ_ONLY });
  assert.equal((await r.host.actions.unassign(r.host.targetOf(item)!)).ok, false);
  assert.deepEqual(r.fake.writes(), [], 'nothing was written to ServiceNow');
});

test('Create story hands the PO side a seed from the ticket (context read by code), or the Jira story already linked; a resolved ticket is refused', async () => {
  const r = await rig({ po: true });
  r.row('INC0000001').description = 'Card payments time out after 30 s.';
  const item = r.item('INC0000001');
  await r.host.act('itsm-create-story', undefined, undefined, item);
  const req = r.stories[0] as { seed: ItsmStorySeed };
  assert.equal(req.seed.itsm, 'INC0000001');
  assert.equal(req.seed.title, 'assigned to me');
  assert.match(req.seed.what, /Card payments time out after 30 s\./);
  assert.match(req.seed.why, /INC0000001/);
  assert.deepEqual(r.fake.writes(), []);
  r.links.set('INC0000001', { jira: 'ABC-6' });
  await r.host.act('itsm-create-story', undefined, undefined, item);
  assert.deepEqual(r.stories[1], { jira: 'ABC-6' });
  const resolved = { ...r.snap, records: r.snap.records.map((x) => (x.number === 'INC0000001' ? { ...x, state: { value: '6', label: 'Resolved' } } : x)) };
  const h = new ItsmHost({ readOnly: () => true, story: async (q) => (r.stories.push(q), { ok: true }), client: () => r.snow, snapshot: () => resolved, links: r.links, activity: r.activity, openChat: async () => ({ ok: true }), focusChat: async () => false, openUrl: () => undefined, toast: () => undefined, say: (t) => void r.calls.said.push(t), refresh: () => undefined, changed: () => undefined, trace: () => undefined, now: () => NOW });
  assert.equal((await h.createStory(item)).ok, false);
  assert.equal(r.stories.length, 2);
});
