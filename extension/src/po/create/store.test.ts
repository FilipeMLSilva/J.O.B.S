// HARDLINE 1 both ways: What and Why are written by a person's event only. A model path cannot write them (refused, and the field is unchanged);
// the person's typed words, the person's click on a suggestion and the person's own chat quote land. Also: saved on every change, survives a reload, the
// create port's idempotency, and the structural scan that no model-side module reaches the person's door.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { memento } from '../actions/fakes.js';
import { DEFAULT_PO_LIFECYCLE } from '../actions/lifecycleConfig.js';
import { IntentRefused, TicketDraftStore, type ModelEvent, type PersonEvent } from './store.js';

const fresh = (m = memento()) => ({ m, store: new TicketDraftStore(m, { now: () => 5, lifecycle: () => DEFAULT_PO_LIFECYCLE }) });
const started = () => {
  const x = fresh();
  x.store.add('Ticket #8', 'SHOP');
  return x;
};

test('a person\'s typed words land in What and Why, and take back the confirmation', () => {
  const { store } = started();
  store.applyPerson('Ticket #8', { type: 'person-typed', section: 'what', text: 'Keep the basket for 7 days.' });
  store.applyPerson('Ticket #8', { type: 'person-typed', section: 'why', text: 'Guests lose their basket.' });
  let d = store.get('Ticket #8')!;
  assert.equal(d.what, 'Keep the basket for 7 days.');
  assert.equal(d.why, 'Guests lose their basket.');
  store.applyPerson('Ticket #8', { type: 'person-confirmed-intent' });
  assert.equal(store.get('Ticket #8')!.intentConfirmed, true);
  d = store.applyPerson('Ticket #8', { type: 'person-typed', section: 'what', text: 'Keep the basket for 14 days.' });
  assert.equal(d.intentConfirmed, false, 'a changed intent has to be confirmed again');
  assert.equal(d.intentSource, 'typed');
});

test('HARDLINE 1, model-origin refused: no model event writes What or Why, and a forged person event is refused at the model door', () => {
  const { store } = started();
  store.applyPerson('Ticket #8', { type: 'person-typed', section: 'what', text: 'My words.' });
  const attempts: unknown[] = [
    { type: 'model-written', section: 'what', text: 'Model words' },
    { type: 'model-set-what', text: 'Model words' },
    { type: 'person-typed', section: 'what', text: 'Model pretending to be a person' },
    { type: 'person-accepted-suggestion', section: 'what' },
    { type: 'person-chat-quote', section: 'why', text: 'Model pretending' },
    { type: 'person-confirmed-intent' },
    { type: '__proto__', section: 'what', text: 'x' },
    undefined,
    null,
    'person-typed',
  ];
  for (const a of attempts) assert.throws(() => store.applyModel('Ticket #8', a as ModelEvent), IntentRefused, JSON.stringify(a));
  const d = store.get('Ticket #8')!;
  assert.equal(d.what, 'My words.', 'What is still the person\'s');
  assert.equal(d.why, '');
  assert.equal(d.intentConfirmed, false);
});

test('HARDLINE 1, the other door: a model event is refused at the person door too', () => {
  const { store } = started();
  for (const a of [{ type: 'model-suggested', section: 'what', text: 'x' }, { type: 'model-proposed-title', title: 'Keep the basket' }, { type: 'nope' }]) {
    assert.throws(() => store.applyPerson('Ticket #8', a as unknown as PersonEvent), IntentRefused);
  }
});

test('a model SUGGESTION sits beside the person\'s text and never in the field; the person\'s click (accept) is what lands it', () => {
  const { store } = started();
  store.applyPerson('Ticket #8', { type: 'person-typed', section: 'what', text: 'Keep the basket.' });
  let d = store.applyModel('Ticket #8', { type: 'model-suggested', section: 'what', text: 'Keep a guest\'s basket for 7 days.' });
  assert.equal(d.what, 'Keep the basket.', 'the field is untouched');
  assert.equal(d.suggestions.what, 'Keep a guest\'s basket for 7 days.');
  d = store.applyPerson('Ticket #8', { type: 'person-accepted-suggestion', section: 'what' });
  assert.equal(d.what, 'Keep a guest\'s basket for 7 days.');
  assert.equal(d.suggestions.what, undefined, 'the suggestion is used up');
  assert.equal(d.intentSource, 'mixed', 'typed first, then accepted: the created ticket says both');
  assert.throws(() => store.applyPerson('Ticket #8', { type: 'person-accepted-suggestion', section: 'why' }), IntentRefused, 'nothing to accept');
});

test('a person can dismiss a suggestion; their own chat quote lands as a chat quote', () => {
  const { store } = started();
  store.applyModel('Ticket #8', { type: 'model-suggested', section: 'why', text: 'Better words.' });
  assert.equal(store.applyPerson('Ticket #8', { type: 'person-dismissed-suggestion', section: 'why' }).suggestions.why, undefined);
  const d = store.applyPerson('Ticket #8', { type: 'person-chat-quote', section: 'why', text: 'Because carts are lost.' });
  assert.equal(d.why, 'Because carts are lost.');
  assert.equal(d.intentSource, 'chat-quote');
});

test('Confirm needs both What and Why', () => {
  const { store } = started();
  store.applyPerson('Ticket #8', { type: 'person-typed', section: 'what', text: 'Only a what.' });
  assert.throws(() => store.applyPerson('Ticket #8', { type: 'person-confirmed-intent' }), /both What and Why/);
});

test('a model proposal fills Title (validated), edge cases (open, not marked), ACCs and an inferred priority, and never replaces the person\'s own', () => {
  const { store } = started();
  store.applyPerson('Ticket #8', { type: 'person-added-edge', text: 'A guest signs in.' });
  store.applyPerson('Ticket #8', { type: 'person-added-acc', text: 'Given a guest, then fine.' });
  let d = store.applyModel('Ticket #8', { type: 'model-proposed-title', title: 'Keep a guest basket' });
  assert.deepEqual([d.title, d.titleBy], ['Keep a guest basket', 'proposed']);
  assert.throws(() => store.applyModel('Ticket #8', { type: 'model-proposed-title', title: 'Bad: title/slug' }), IntentRefused, 'the validator also guards the model door');
  d = store.applyModel('Ticket #8', { type: 'model-proposed-edge-cases', items: [{ text: 'Item off sale.', leaning: 'inconclusive' }] });
  assert.deepEqual(d.edgeCases.map((e) => [e.text, e.state, e.by]), [['A guest signs in.', 'settled', 'person'], ['Item off sale.', 'open', 'proposed']]);
  d = store.applyModel('Ticket #8', { type: 'model-proposed-accs', items: ['Given X, when Y, then Z.'] });
  assert.deepEqual(d.accs.map((a) => a.by), ['person', 'proposed']);
  d = store.applyModel('Ticket #8', { type: 'model-proposed-priority', value: 'High', reason: 'Lost baskets cost orders.' });
  assert.deepEqual([d.classification.priority?.value, d.classification.priority?.inferred], ['High', true]);
  d = store.applyPerson('Ticket #8', { type: 'person-set-priority', value: 'Low' });
  assert.equal(d.classification.priority?.inferred, false);
  d = store.applyModel('Ticket #8', { type: 'model-proposed-priority', value: 'Highest' });
  assert.equal(d.classification.priority?.value, 'Low', 'a priority the person chose is not replaced by a proposal');
});

test('saved on every change and survives a reload; a created draft cannot be changed any more', () => {
  const { m, store } = started();
  store.applyPerson('Ticket #8', { type: 'person-typed', section: 'what', text: 'Persisted.' });
  const again = new TicketDraftStore(m);
  assert.equal(again.get('Ticket #8')!.what, 'Persisted.');
  again.markCreated('Ticket #8', 'SHOP-9');
  assert.throws(() => again.applyPerson('Ticket #8', { type: 'person-typed', section: 'what', text: 'Too late.' }), /already created/);
});

test('onChange follows every change (the tracker row), and a duplicate draft number is refused', () => {
  const seen: string[] = [];
  const x = new TicketDraftStore(memento(), { onChange: (d) => void seen.push(`${d.id}:${d.what}`) });
  x.add('Ticket #1', 'SHOP');
  x.applyPerson('Ticket #1', { type: 'person-typed', section: 'what', text: 'abc' });
  assert.deepEqual(seen, ['Ticket #1:', 'Ticket #1:abc']);
  assert.throws(() => x.add('Ticket #1', 'SHOP'), /already exists/);
});

test('the create port: claim takes a draft once, a refusal reopens it, a create marks it, and a reload in the middle is remembered', () => {
  const { m, store } = started();
  assert.equal(store.claim('Ticket #8'), false, 'an empty draft is not ready to create');
  const d = store.get('Ticket #8')!;
  store.applyPerson(d.id, { type: 'person-typed', section: 'what', text: 'w' });
  store.applyPerson(d.id, { type: 'person-typed', section: 'why', text: 'y' });
  store.applyPerson(d.id, { type: 'person-confirmed-intent' });
  store.applyPerson(d.id, { type: 'person-typed', section: 'title', text: 'Keep the basket' });
  store.applyPerson(d.id, { type: 'person-edge-none', none: true });
  store.applyPerson(d.id, { type: 'person-added-acc', text: 'Given a, then b.' });
  store.applyPerson(d.id, { type: 'person-set-priority', value: 'High' });
  assert.equal(store.asBatchDraft(d.id)!.status, 'ready');
  assert.equal(store.claim(d.id), true);
  assert.equal(store.claim(d.id), false, 'a second claim in the same window is refused');
  const reloaded = new TicketDraftStore(m);
  assert.equal(reloaded.asBatchDraft(d.id)!.resumed, true, 'a reload mid-create is known, so the writer looks for the ticket first');
  assert.equal(reloaded.claim(d.id), true, 'and the person may go on');
  reloaded.markRefused(d.id, 'Jira refused it');
  assert.equal(reloaded.asBatchDraft(d.id)!.status, 'refused');
  assert.equal(reloaded.claim(d.id), true);
  reloaded.markCreated(d.id, 'SHOP-9');
  assert.equal(reloaded.claim(d.id), false, 'created: never again');
  assert.equal(reloaded.asBatchDraft(d.id)!.createdKey, 'SHOP-9');
});

// ---- structural: the model side has no way to the person's door --------------------------------------------------------------------

const dir = __dirname;
const code = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('structure: the proposer and the lists never name the person door or a person\'s event; only the store, the services and the Create actions do', () => {
  for (const f of ['propose.ts', 'lists.ts']) {
    const text = code(readFileSync(join(dir, f), 'utf8'));
    assert.doesNotMatch(text, /applyPerson|person-[a-z-]+|PersonEvent|\.person\(/, `${f} must not reach the person's door`);
  }
  const holders = readdirSync(join(dir, '..'), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('fakes.ts'))
    .filter((f) => /applyPerson\(|\.person\(/.test(code(readFileSync(join(dir, '..', f), 'utf8'))))
    .map((f) => f.replace(/\\/g, '/'))
    .sort();
  // the store defines it, the service passes it on, the Create actions and the surface's autosave are the only callers
  assert.deepEqual(holders, ['actions/autonomyRunner.ts', 'actions/createActions.ts', 'actions/researchActions.ts', 'batch/service.ts', 'create/service.ts', 'create/store.ts', 'create/view.ts']);
});
