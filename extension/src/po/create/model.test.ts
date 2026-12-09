// /M2: the Create draft's pure rules: the Title validator (both ways), the slug, completeness, the create bar, the lifecycle label rule, the description.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_PO_LIFECYCLE } from '../actions/lifecycleConfig.js';
import {
  blankDraft,
  CREATE_STEPS,
  createStage,
  gapsOf,
  gapsToFill,
  pendingProposals,
  descriptionOf,
  fingerprint,
  intentReady,
  labelsFor,
  needsDevRefinement,
  openSections,
  parseEdgeLine,
  readyToCreate,
  sanitizeTitle,
  sectionGap,
  slugOf,
  validateTitle,
  type TicketDraft,
} from './model.js';

const complete = (): TicketDraft => ({
  ...blankDraft('Ticket #8', 'SHOP', 1),
  what: 'Guests who leave checkout keep their basket for 7 days; on day 8 it is emptied.',
  why: 'A guest who leaves checkout loses the basket and starts again, which costs us finished orders.',
  intentConfirmed: true,
  title: 'Keep a guest basket for 7 days',
  edgeCases: [{ id: 'e1', text: 'A guest signs in: the baskets merge.', state: 'settled', by: 'person' }],
  accs: [{ id: 'a1', text: 'Given a guest, when they return within 7 days, then the basket is the same.', by: 'proposed' }],
  classification: { priority: { value: 'High', inferred: true }, labels: ['basket'], components: ['Basket'] },
});

test('Title, accepted: short, direct, letters, digits, spaces and hyphens only', () => {
  for (const t of ['Keep a guest basket for 7 days', 'Fix the 2-step login', '  Cafe   menu  ', 'Réduire le délai de paiement']) {
    const v = validateTitle(t);
    assert.ok(v.ok, t);
  }
  assert.equal((validateTitle('  Cafe   menu  ') as { title: string }).title, 'Cafe menu');
});

test('Title, refused (the other way): every special character, too short, too long, edges and doubles, each with a reason in words', () => {
  const bad: [string, RegExp][] = [
    ['Keep a guest’s basket', /apostrophe/],
    ["Don't lose the basket", /apostrophe/],
    ['Fix: login/logout (again)', /special characters/],
    ['Basket #8', /special characters/],
    ['Basket & cart', /special characters/],
    ['Make it 100% faster', /special characters/],
    ['a/b', /special characters/],
    ['ab', /at least 3/],
    ['', /at least 3/],
    ['x'.repeat(73), /keep it under/],
    ['-leading hyphen', /start or end/],
    ['trailing hyphen-', /start or end/],
    ['double--hyphen here', /double hyphen/],
    ['--- ---', /start or end|letters/],
    ['emoji \u{1F600} title', /special characters/],
  ];
  for (const [t, why] of bad) {
    const v = validateTitle(t);
    assert.ok(!v.ok, `refused: ${JSON.stringify(t)}`);
    if (!v.ok) assert.match(v.why, why, t);
  }
});

test('the slug of a valid title is a safe branch name', () => {
  assert.equal(slugOf('Keep a guest basket for 7 days'), 'keep-a-guest-basket-for-7-days');
  assert.equal(slugOf('Réduire le délai de paiement'), 'reduire-le-delai-de-paiement');
  assert.equal(slugOf('A'.repeat(10) + ' ' + 'b'.repeat(60)).length <= 50, true);
  for (const t of ['Keep a guest basket for 7 days', 'Fix the 2-step login']) assert.match(slugOf(t), /^[a-z0-9]+(-[a-z0-9]+)*$/);
});

test('sanitizeTitle: a proposal with special characters becomes the nearest valid title, and nothing usable becomes undefined', () => {
  assert.equal(sanitizeTitle('Keep a guest’s basket for 7 days!'), 'Keep a guest basket for 7 days');
  assert.equal(sanitizeTitle('"Fix: login/logout (again)"'), 'Fix login logout again');
  assert.ok(sanitizeTitle('word '.repeat(40))!.length <= 72);
  assert.equal(sanitizeTitle('!!! ???'), undefined);
  assert.equal(sanitizeTitle('a'), undefined);
  // every result is itself valid
  for (const raw of ['Keep a guest’s basket', 'Make it 100% faster!!', 'x'.repeat(200) + ' end']) {
    const t = sanitizeTitle(raw);
    if (t) assert.ok(validateTitle(t).ok, t);
  }
});

test('sections complete in template order, each with a reason while it is not', () => {
  const d = blankDraft('Ticket #8', 'SHOP', 1);
  assert.equal(openSections(d).length, 6);
  assert.match(sectionGap(d, 'what')!, /Write What/);
  assert.match(sectionGap(d, 'edgeCases')!, /edge case/);
  assert.match(sectionGap(d, 'classification')!, /priority/i);
  const c = complete();
  assert.deepEqual(openSections(c), []);
  assert.ok(readyToCreate(c));
});

test('an edge case nobody has looked at is not complete; "no edge case foreseen" is the person\'s own statement', () => {
  const d = complete();
  d.edgeCases = [{ id: 'e1', text: 'x', state: 'open', by: 'proposed' }];
  assert.match(sectionGap(d, 'edgeCases')!, /Settled or Inconclusive/);
  d.edgeCases = [];
  d.edgeNone = true;
  assert.equal(sectionGap(d, 'edgeCases'), undefined);
});

test('the create bar follows the page (Title, What, Why, Acceptance criteria, Edge cases, Details): What stays open until the person confirmed What and Why, then Create', () => {
  assert.deepEqual(CREATE_STEPS, ['Title', 'What', 'Why', 'Acceptance criteria', 'Edge cases', 'Details', 'Research', 'Create']);
  const d = complete();
  d.intentConfirmed = false;
  assert.equal(createStage(d), 1, 'the title is written; What waits for the confirmation');
  assert.ok(!intentReady(d) && !readyToCreate(d));
  d.intentConfirmed = true;
  assert.equal(createStage(d), 6);
  d.classification.priority = undefined;
  assert.equal(createStage(d), 5);
  d.accs = [];
  assert.equal(createStage(d), 3);
  d.title = '';
  assert.equal(createStage(d), 0);
});

test('The gaps: exactly the sections that are empty or wait for the person\'s OK, in page order, and none once it is ready', () => {
  const blank = blankDraft('Ticket #8', 'SHOP', 1);
  assert.deepEqual(gapsOf(blank).map((g) => `${g.section}:${g.kind}`), ['title:empty', 'what:empty', 'why:empty', 'accs:empty', 'edgeCases:empty', 'classification:empty']);
  const d = complete();
  assert.deepEqual(gapsOf(d), []);
  d.intentConfirmed = false;
  d.title = 'Bad title!';
  d.edgeCases = [{ id: 'e1', text: 'x', state: 'open', by: 'proposed', leaning: 'settled' }];
  assert.deepEqual(gapsOf(d).map((g) => `${g.section}:${g.kind}`), ['title:fix', 'what:confirm', 'why:confirm', 'edgeCases:confirm']);
  const s = { ...complete(), suggestions: { why: 'Better.' } };
  assert.deepEqual(gapsOf(s).map((g) => `${g.section}:${g.kind}`), ['why:confirm'], 'a suggestion waits for the person even beside confirmed words');
  const sugOnly = { ...blank, suggestions: { what: 'From the work.' } };
  assert.equal(gapsOf(sugOnly).find((g) => g.section === 'what')!.kind, 'confirm', 'an empty field with a suggestion waits for the OK');
});

test('Fill the gaps proposes only EMPTY sections: What / Why only with something to draw from, the rest only after the confirmation', () => {
  const blank = blankDraft('Ticket #8', 'SHOP', 1);
  assert.deepEqual(gapsToFill(blank), [], 'nothing written, no work: nothing to suggest from');
  assert.deepEqual(gapsToFill({ ...blank, adhoc: { id: 'chat-1' } }), ['what', 'why'], 'ad-hoc work: both, as suggestions');
  assert.deepEqual(gapsToFill({ ...blank, what: 'Keep the basket.' }), ['why'], 'the other half is there');
  assert.deepEqual(gapsToFill({ ...blank, what: 'Keep the basket.', suggestions: { why: 'x' } }), [], 'a suggestion already waits');
  assert.deepEqual(gapsToFill({ ...blank, what: 'a', why: 'b' }), [], 'written, not confirmed: nothing else yet');
  const d = { ...complete(), title: '', accs: [], edgeCases: [], classification: { labels: [], components: [] } };
  assert.deepEqual(gapsToFill(d), ['title', 'edgeCases', 'accs', 'classification']);
  assert.deepEqual(gapsToFill({ ...d, title: 'Typed by me', edgeNone: true }), ['accs', 'classification'], 'a written title and "none foreseen" are not gaps to fill');
  assert.equal(pendingProposals({ ...complete(), suggestions: { what: 'x' }, edgeCases: [{ id: 'e', text: 't', state: 'open', by: 'proposed', leaning: 'inconclusive' }] }), 2);
});

test('refine-by-devs: an edge case marked Inconclusive or left unmarked needs the developers; a lean alone does not mark it; every created ticket carries the tag', () => {
  const d = complete();
  assert.equal(needsDevRefinement(d), false);
  // The tag goes on every created ticket in labels mode (needsDevRefinement no longer decides the label)
  assert.deepEqual(labelsFor(d, DEFAULT_PO_LIFECYCLE), ['basket', 'refine-by-devs']);
  d.edgeCases = [{ id: 'e2', text: 'y', state: 'open', by: 'proposed', leaning: 'inconclusive' }];
  assert.equal(needsDevRefinement(d), true, 'an unmarked edge case is not settled, so the developers refine it');
  assert.equal(d.edgeCases[0]!.state, 'open', 'a lean alone does not mark it');
  d.edgeCases = [{ id: 'e2', text: 'y', state: 'settled', by: 'proposed', leaning: 'inconclusive' }];
  assert.equal(needsDevRefinement(d), false, 'marked Settled: no refinement, whatever the lean');
  d.edgeCases = [{ id: 'e2', text: 'y', state: 'inconclusive', by: 'proposed', leaning: 'inconclusive' }];
  assert.equal(needsDevRefinement(d), true);
  assert.deepEqual(labelsFor(d, DEFAULT_PO_LIFECYCLE), ['basket', 'refine-by-devs']);
  assert.deepEqual(labelsFor(d, { ...DEFAULT_PO_LIFECYCLE, mode: 'statuses' }), ['basket'], 'in statuses mode no lifecycle label is written at create');
});

test('the description is the 2.2.2 layout (What as the story, Why, edge cases) without the criteria, which go to Jira\'s own field', () => {
  const d = complete();
  d.edgeCases.push({ id: 'e2', text: 'An item is off sale after day 3.', state: 'inconclusive', by: 'person' });
  const text = descriptionOf(d);
  assert.match(text, /^## What\nGuests who leave checkout keep their basket/, 'What under its own heading');
  assert.match(text, /## Why\nA guest who leaves checkout loses the basket/);
  assert.match(text, /## Edge cases to settle in refinement\n- A guest signs in: the baskets merge\.\n- An item is off sale after day 3\. \(inconclusive: the developers refine this\)/);
  assert.doesNotMatch(text, /Acceptance Criteria|Given a guest/);
  d.edgeCases.push({ id: 'e3', text: 'The basket is shared.', state: 'open', by: 'proposed', leaning: 'settled' });
  assert.match(descriptionOf(d), /- The basket is shared\. \(inconclusive: the developers refine this\)/, 'an unmarked edge case goes as not settled');
  assert.deepEqual(parseEdgeLine('An item is off sale after day 3. (inconclusive: the developers refine this)'), { text: 'An item is off sale after day 3.', state: 'inconclusive' });
});

test('the fingerprint moves with every part Create writes, and with nothing else', () => {
  const a = complete();
  const f = fingerprint(a);
  assert.equal(fingerprint({ ...a, updatedAt: 99, seq: 5, note: 'x' }), f);
  assert.notEqual(fingerprint({ ...a, title: 'Keep the basket' }), f);
  assert.notEqual(fingerprint({ ...a, classification: { ...a.classification, labels: ['guest'] } }), f);
  assert.notEqual(fingerprint({ ...a, accs: [] }), f);
});

test('validateTitle: a typed apostrophe is named in the message, not silently removed', () => {
  for (const t of ["Keep a guest's basket", 'Keep a guest’s basket', "Don't lose it"]) {
    const v = validateTitle(t);
    assert.equal(v.ok, false, t);
    assert.match((v as { why: string }).why, /apostrophe/, t);
  }
  assert.equal(validateTitle('Keep a guest basket').ok, true);
});

test("endedSentence: one full stop at the end of the person's own sentence, whatever it ended with", async () => {
  const { endedSentence } = await import('./render.js');
  assert.equal(endedSentence('it is emptied.'), 'it is emptied.');
  assert.equal(endedSentence('it is emptied!'), 'it is emptied!');
  assert.equal(endedSentence('is it emptied?'), 'is it emptied?');
  assert.equal(endedSentence('it is emptied'), 'it is emptied.');
  assert.ok(endedSentence('a '.repeat(100)).endsWith('...'));
  assert.ok(!endedSentence('word '.repeat(5), 12).includes('.…'));
});
