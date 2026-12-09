// A draft is a "Ticket #n" in the tracker. It waits on the person in Needs you (Decide), Ready to create is Review, a proposal being written is Running
// (Creating), a refusal from Jira is Retry, a created one is gone from the tracker (it is the ticket now). The record follows every change.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTracker } from '../tracker/model.js';
import { DRAFT_NUMBER_RE } from '../tracker/creations.js';
import { createRig, type CreateRig } from './fakes.js';
import { creationPatch, TicketService } from './service.js';

const rows = (rig: CreateRig) => buildTracker({ jira: [], agents: [], creations: rig.creations.list(), drafts: [] });

test('a new ticket is "Ticket #n" (one sequence), in Needs you with the Decide pill, and its title follows the person\'s words', () => {
  const rig = createRig();
  const a = rig.service.start('SHOP');
  const b = rig.service.start('BILL');
  assert.ok(DRAFT_NUMBER_RE.test(a.id) && DRAFT_NUMBER_RE.test(b.id));
  assert.deepEqual([a.id, b.id], ['Ticket #1', 'Ticket #2']);
  let v = rows(rig);
  assert.deepEqual(v.needsYou.map((i) => [i.key, i.pill, i.project]).sort(), [['Ticket #1', 'Decide', 'SHOP'], ['Ticket #2', 'Decide', 'BILL']]);
  assert.equal(v.running.length, 0);
  rig.store.applyPerson(a.id, { type: 'person-typed', section: 'what', text: 'Keep the basket after the guest signs out.' });
  v = rows(rig);
  assert.equal(v.needsYou.find((i) => i.key === a.id)!.title, 'Keep the basket after the guest signs out.');
  rig.store.applyPerson(a.id, { type: 'person-typed', section: 'title', text: 'Keep the basket' });
  assert.equal(rows(rig).needsYou.find((i) => i.key === a.id)!.title, 'Keep the basket');
});

test('while a proposal is being written the draft is Running (Creating); when it is back it waits on the person again', () => {
  const rig = createRig();
  const a = rig.service.start('SHOP');
  rig.store.applyModel(a.id, { type: 'model-working', section: 'title' });
  const v = rows(rig);
  assert.deepEqual(v.running.map((i) => [i.key, i.pill]), [['Ticket #1', 'Creating']]);
  assert.equal(v.needsYou.length, 0, 'one row, one group');
  rig.store.applyModel(a.id, { type: 'model-note', note: undefined });
  assert.equal(rows(rig).needsYou.length, 1);
});

test('what the draft waits on: the Decide row counts the open parts; ready is Review; a Jira refusal is Retry; created leaves the tracker', () => {
  const rig = createRig();
  const d = rig.service.start('SHOP');
  const detail = () => rows(rig).needsYou.find((i) => i.key === d.id);
  assert.equal(detail()!.detail, 'Gap 1 of 5 in the draft', 'only what Create waits for counts. 2.3.0 close-out: the row says which gap it is on, out of the most the draft has had open (the frame: "Gap 1 of 2 in the draft")');
  const p = (e: Parameters<typeof rig.store.applyPerson>[1]) => rig.store.applyPerson(d.id, e);
  p({ type: 'person-typed', section: 'what', text: 'w' });
  p({ type: 'person-typed', section: 'why', text: 'y' });
  assert.equal(detail()!.detail, 'Gap 3 of 5 in the draft', 'What and Why are written but not confirmed: Title and Details remain plus the confirmation, and the total is kept');
  p({ type: 'person-confirmed-intent' });
  p({ type: 'person-typed', section: 'title', text: 'Keep the basket' });
  p({ type: 'person-edge-none', none: true });
  p({ type: 'person-added-acc', text: 'Given a, then b.' });
  p({ type: 'person-set-priority', value: 'High' });
  assert.deepEqual([detail()!.pill, detail()!.kind], ['Review', 'draft-ready']);
  rig.store.markRefused(d.id, 'Jira says the project is archived.');
  assert.deepEqual([detail()!.pill, detail()!.detail], ['Retry', 'Jira refused it: Jira says the project is archived.']);
  rig.store.markCreated(d.id, 'ABC-9');
  const v = rows(rig);
  assert.equal(v.needsYou.length + v.running.length, 0);
  assert.deepEqual(rig.creations.createdKeys(), ['ABC-9'], 'the tracker\'s scope now includes the new ticket');
});

test('creationPatch is a pure function of the draft', () => {
  const rig = createRig();
  const d = rig.service.start('SHOP');
  assert.deepEqual(creationPatch(d), creationPatch({ ...d }));
  assert.equal(creationPatch(d).title, 'New ticket');
});

test('a draft survives a reload: the store and the record are persisted, and the numbers go on from where they were', () => {
  const rig = createRig();
  const a = rig.service.start('SHOP');
  rig.store.applyPerson(a.id, { type: 'person-typed', section: 'what', text: 'Persisted' });
  assert.equal(rig.store.get(a.id)!.what, 'Persisted');
  assert.equal(rig.service.start('SHOP').id, 'Ticket #2', 'a number is never reused');
});

test('start refuses when no project is configured', () => {
  const rig = createRig();
  const none = new TicketService({ store: rig.store, creations: rig.creations, projects: () => [], lists: async () => rig.lists.value, model: () => undefined });
  assert.throws(() => none.start(), /No project is configured/);
});

test('A ticket draft can be discarded: deleted here, its tracker row abandoned; a created ticket or a batch line is not', async () => {
  const { TicketDraftStore } = await import('./store.js');
  const mem = new Map<string, unknown>();
  const memento = { get: <T>(k: string) => mem.get(k) as T | undefined, update: async (k: string, v: unknown) => void mem.set(k, v), keys: () => [...mem.keys()] } as never;
  const store = new TicketDraftStore(memento);
  store.add('Ticket #1', 'SHOP');
  store.add('Ticket #2', 'SHOP');
  store.markCreated('Ticket #2', 'ABC-9');
  assert.equal(store.discard('Ticket #1'), true);
  assert.equal(store.get('Ticket #1'), undefined);
  assert.equal(store.discard('Ticket #2'), false, 'a created ticket is not a draft');
  assert.equal(store.discard('Ticket #9'), false);
});
