// After Create the draft IS the ticket: the focus panel reads what Create wrote (the 2.2.2 description layout, the edge cases with their marks, the criteria
// from Jira's own Acceptance Criteria field or the description section) and says who validated What and Why, and how. Over a fake Jira.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markdownToWiki } from '../../jira/markdownToWiki.js';
import { markWrite } from '../../provenance/marker.js';
import { memento } from '../actions/fakes.js';
import { DEFAULT_PO_LIFECYCLE } from '../actions/lifecycleConfig.js';
import { PoLocalState } from '../actions/state.js';
import { DraftBook } from '../tracker/drafts.js';
import { demoTracker, DEMO_NOW } from '../cockpit/demo.js';
import { readDetail } from '../cockpit/detail.js';
import { blankDraft, descriptionOf, type TicketDraft } from './model.js';
import { createRig } from './fakes.js';

const draft = (): TicketDraft => ({
  ...blankDraft('Ticket #8', 'SHOP', 1),
  what: 'Guests who leave checkout keep their basket for 7 days.',
  why: 'A guest who leaves loses the basket.',
  intentConfirmed: true,
  title: 'Keep a guest basket for 7 days',
  edgeCases: [
    { id: 'e1', text: 'A guest signs in.', state: 'settled', by: 'person' },
    { id: 'e2', text: 'An item goes off sale.', state: 'inconclusive', by: 'person' },
  ],
  accs: [{ id: 'a1', text: 'Given a guest, then the basket stays.', by: 'person' }],
  classification: { priority: { value: 'High', inferred: false }, epic: { key: 'SHOP-9', summary: 'Guest checkout' }, labels: ['basket', 'refine-by-devs'], components: ['Basket'] },
});

const deps = (fields: Record<string, unknown>, over = {}) => ({
  jira: { issue: async () => ({ key: 'SHOP-101', fields: { summary: 'Keep a guest basket for 7 days', status: { name: 'Backlog' }, labels: ['basket', 'refine-by-devs'], project: { key: 'SHOP', name: 'checkout' }, ...fields } }) },
  state: new PoLocalState(memento(), () => DEMO_NOW),
  drafts: new DraftBook(memento(), () => 1),
  changes: { get: async () => undefined },
  lifecycle: () => DEFAULT_PO_LIFECYCLE,
  now: () => DEMO_NOW,
  me: () => ({ name: 'powner', displayName: 'P. Owner' }),
  ...over,
});
const item = { ...demoTracker().needsYou[0]!, key: 'SHOP-101', group: 'watching' as const };

test('the created ticket\'s tabs: What and Why from the description, the edge cases with Settled / Inconclusive, the criteria from the Acceptance Criteria field', async () => {
  const d = await readDetail(deps({ description: descriptionOf(draft()), customfield_10200: '- Given a guest, then the basket stays.' }, { acceptanceFields: async () => ['customfield_10200'] }), item);
  assert.equal(d!.what, 'Guests who leave checkout keep their basket for 7 days.');
  assert.equal(d!.why, 'A guest who leaves loses the basket.');
  assert.deepEqual(d!.edge, [{ text: 'A guest signs in.', state: 'settled' }, { text: 'An item goes off sale.', state: 'inconclusive' }]);
  assert.deepEqual(d!.accs, ['Given a guest, then the basket stays.']);
  assert.equal(d!.stage, 1, 'refine-by-devs: Refine by Devs (stage 1)');
});

test('the criteria the create screen refused sit in the description\'s section, and the tab reads them there', async () => {
  const d = await readDetail(deps({ description: `${descriptionOf(draft())}\n## Acceptance Criteria\n- Given a guest, then the basket stays.\n` }, { acceptanceFields: async () => [] }), item);
  assert.deepEqual(d!.accs, ['Given a guest, then the basket stays.']);
});

test('the Why tab says who validated What and Why and how, only from J.O.B.S\'s own record of a person\'s act, never inferred', async () => {
  const rig = createRig();
  const t = rig.service.start('SHOP');
  rig.store.applyPerson(t.id, { type: 'person-typed', section: 'what', text: 'Keep it.' });
  rig.store.applyModel(t.id, { type: 'model-suggested', section: 'why', text: 'Better why.' });
  rig.store.applyPerson(t.id, { type: 'person-accepted-suggestion', section: 'why' });
  rig.store.applyPerson(t.id, { type: 'person-confirmed-intent' });
  rig.store.markCreated(t.id, 'SHOP-101');
  const d = await readDetail(deps({ description: 'x' }, { created: (k: string) => rig.store.byCreatedKey(k) }), item);
  assert.equal(d!.intent?.who, 'P. Owner');
  assert.equal(d!.intent?.source, 'Typed by you, and a suggestion you accepted');
  assert.equal(d!.intent?.improved, true);
  // a ticket this window did not create has no such line
  const other = await readDetail(deps({ description: 'x' }, { created: () => undefined }), { ...item, key: 'SHOP-5' });
  assert.equal(other!.intent, undefined);
});

// Marks round-trip exactly through what Jira stores (the markdown-to-wiki conversion escapes `(`, and the provenance footer is last in the text).
const stored = (d: TicketDraft): string => markWrite(markdownToWiki(descriptionOf(d)), 'run-1', 'jira');
const withEdges = (edges: [string, 'settled' | 'inconclusive'][], none = false): TicketDraft => ({ ...draft(), edgeNone: none, edgeCases: edges.map(([text, state], n) => ({ id: `e${n}`, text, state, by: 'person' as const })) });

test('every mark round-trips with the provenance footer present, and the footer is never an edge case (write -> Jira wiki text -> read)', async () => {
  const cases: [string, [string, 'settled' | 'inconclusive'][]][] = [
    ['settled only', [['A guest signs in.', 'settled']]],
    ['inconclusive only', [['An item goes off sale (stock may lag).', 'inconclusive']]],
    ['both, in order', [['A guest signs in.', 'settled'], ['Two tabs are open.', 'inconclusive'], ['Basket is empty.', 'settled']]],
  ];
  for (const [name, edges] of cases) {
    const text = stored(withEdges(edges));
    assert.match(text, /Written by J\.O\.B\.S/, `${name}: the footer is in the stored text`);
    const d = await readDetail(deps({ description: text }), item);
    assert.deepEqual(d!.edge, edges.map(([t, s]) => ({ text: t, state: s })), name);
    assert.equal(d!.why, 'A guest who leaves loses the basket.', `${name}: Why does not swallow the footer`);
  }
});

test('no edge case: the footer is not read as one, and it is not in Why or What either', async () => {
  const d = await readDetail(deps({ description: stored(withEdges([], true)) }), item);
  assert.deepEqual(d!.edge, []);
  assert.doesNotMatch(`${d!.what}${d!.why}`, /Written by/);
});
