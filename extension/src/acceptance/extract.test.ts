// The acceptance-criteria chain (items 1-7 of the A + I "Tests owed"). Pure functions; the only fakes are the spies in item 6.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONFIDENCE,
  confidenceLevel,
  descriptionChecklist,
  discoverFields,
  extractAcceptance,
  extractDeterministic,
  findDescriptionSection,
  parseChecklist,
  parseCriteriaLines,
  parseDeducedCriteria,
  parseFieldValue,
  sourceTag,
  type AccDeducer,
  type CodeIntentSource,
} from './extract.js';
import type { JiraField } from '../jira/types.js';

const texts = (items: { text: string }[]): string[] => items.map((i) => i.text);

// --- 1. The field rung -----------------------------------------------------------------------------------------------------

test('field rung: wiki, plain lines, an array, ADF and {value} all give items in order', () => {
  assert.deepEqual(texts(parseFieldValue('* a\n* b\n# c')), ['a', 'b', 'c'], 'wiki bullets and numbers are not bold or headings');
  assert.deepEqual(texts(parseFieldValue('one\ntwo')), ['one', 'two']);
  assert.deepEqual(texts(parseFieldValue(['x', 'y'])), ['x', 'y']);
  const adf = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'adf one' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'adf two' }] }] };
  assert.deepEqual(texts(parseFieldValue(adf)), ['adf one', 'adf two']);
  assert.deepEqual(texts(parseFieldValue({ value: 'only' })), ['only']);
  assert.deepEqual(parseFieldValue(''), []);
  assert.deepEqual(parseFieldValue('   \n  '), []);
  assert.deepEqual(parseFieldValue(null), []);
  assert.deepEqual(parseFieldValue(42), []);
});

test('field rung: (/) and [x] marks give done, (x) and [ ] give not done, no mark gives no done at all', () => {
  // Regression found by this test: wikiToMarkdown turned `[x]` into a link `[](x)`, so a wiki checkbox in a field was lost.
  const items = parseFieldValue('(/) ticked\n(x) failed\n[x] boxed\n[ ] open\nplain');
  assert.deepEqual(
    items.map((i) => [i.text, i.done]),
    [['ticked', true], ['failed', false], ['boxed', true], ['open', false], ['plain', undefined]],
  );
  assert.ok(!('done' in items[4]!), 'an unmarked line carries no done key');
});

test('the field wins over the description (swapping the rungs must fail this)', () => {
  const r = extractDeterministic({
    summary: 's',
    description: '## Acceptance Criteria\n- from the description',
    fields: [{ id: 'customfield_1', name: 'Acceptance Criteria', value: '* from the field' }],
  });
  assert.equal(r.source, 'field');
  assert.equal(r.confidence, 0.95);
  assert.equal(r.via, 'Acceptance Criteria');
  assert.deepEqual(texts(r.items), ['from the field']);
  assert.equal(r.canDeduce, false);
});

test('an empty field falls through to the description, and the tried list says so', () => {
  const r = extractDeterministic({ summary: 's', description: '## Acceptance Criteria\n- d1', fields: [{ id: 'customfield_1', name: 'AC', value: '' }] });
  assert.equal(r.source, 'description');
  assert.equal(r.confidence, 0.85);
  assert.deepEqual(r.tried, [{ source: 'field', found: 0, via: 'AC' }, { source: 'description', found: 1, via: 'Acceptance Criteria' }]);
});

// --- 2. Heading forms ------------------------------------------------------------------------------------------------------

test('every heading form opens the acceptance section', () => {
  const forms: [string, string][] = [
    ['## Acceptance Criteria', 'Acceptance Criteria'],
    ['h2. Acceptance Criteria', 'Acceptance Criteria'],
    ['*Acceptance Criteria*', 'Acceptance Criteria'],
    ['**Acceptance Criteria:**', 'Acceptance Criteria'],
    ['Acceptance Criteria:', 'Acceptance Criteria'],
    ['## Definition of Done', 'Definition of Done'],
    ['h3. DoD', 'DoD'],
    ['### AC', 'AC'],
  ];
  for (const [head, name] of forms) {
    const s = findDescriptionSection(`Intro text\n\n${head}\n- first\n- second`);
    assert.ok(s, head);
    assert.equal(s.heading, name, head);
    assert.deepEqual(s.lines.filter((l) => l.trim()), ['- first', '- second'], head);
  }
});

test('the section stops at the next heading and at a rule', () => {
  assert.deepEqual(findDescriptionSection('## Acceptance Criteria\n- a\n- b\n## Notes\n- z')?.lines, ['- a', '- b']);
  assert.deepEqual(findDescriptionSection('h2. Acceptance Criteria\n* a\nh2. Notes\n* z')?.lines, ['* a']);
  assert.deepEqual(findDescriptionSection('**Acceptance Criteria:**\n- a\n---\n- z')?.lines, ['- a']);
  assert.deepEqual(findDescriptionSection('## Acceptance Criteria\n- a\n**Risks**\n- z')?.lines, ['- a'], 'a whole-line bold ends it');
});

test('a bold line that only STARTS with bold is not a heading (the includes guard), and prose "AC: foo" is not a section', () => {
  // `**Given** the user clicks **Save**` would read as one bold span "Given** the user clicks **Save" without the guard and end the section.
  const s = findDescriptionSection('## Acceptance Criteria\n- a\n**Given** the user clicks **Save**\n- b');
  assert.deepEqual(s?.lines, ['- a', '**Given** the user clicks **Save**', '- b']);
  assert.equal(findDescriptionSection('**Given** the user x\n- a'), undefined);
  assert.equal(findDescriptionSection('AC: foo\n- b'), undefined);
  assert.equal(findDescriptionSection('Notes:\n- b'), undefined);
});

// --- 3. Lists --------------------------------------------------------------------------------------------------------------

test('lists: bullets, 1. and 1), nested, wrapped continuation lines and checkboxes', () => {
  const items = parseCriteriaLines('- a\n  wrapped on\n  - nested\n1. one\n2) two\n- [x] done one\n- [ ] open one');
  assert.deepEqual(texts(items), ['a wrapped on', 'nested', 'one', 'two', 'done one', 'open one']);
  assert.equal(items[4]!.done, true);
  assert.equal(items[5]!.done, false);
  assert.equal(items[0]!.done, undefined);
});

test('Gherkin: a Given opens a group, When/Then/And/But join it, a second Given splits, a Scenario title joins its steps', () => {
  const items = parseCriteriaLines('Given a\nWhen b\nThen c\nAnd d\nGiven e\nThen f\nScenario: Title\nGiven g\nThen h');
  assert.deepEqual(texts(items), ['Given a\nWhen b\nThen c\nAnd d', 'Given e\nThen f', 'Scenario: Title\nGiven g\nThen h']);
});

test('ids are stable for the same text and unique for repeats', () => {
  const a = parseCriteriaLines('- same\n- same\n- Same\n- other');
  assert.equal(new Set(a.map((i) => i.id)).size, 4);
  assert.match(a[1]!.id, /-2$/);
  assert.match(a[2]!.id, /-3$/);
  assert.equal(parseCriteriaLines('- other')[0]!.id, a[3]!.id, 'the id depends on the text only');
  assert.equal(parseCriteriaLines('-   OTHER ')[0]!.id, a[3]!.id, 'case and spacing do not change it');
});

test('at most 60 items and 600 characters each', () => {
  const many = parseCriteriaLines(Array.from({ length: 70 }, (_, i) => `- item ${i}`).join('\n'));
  assert.equal(many.length, 60);
  const long = parseCriteriaLines(`- ${'x'.repeat(700)}`)[0]!;
  assert.equal(long.text.length, 600);
  assert.ok(long.text.endsWith('…'));
});

// --- 4. Checklists ---------------------------------------------------------------------------------------------------------

test('Smart-Checklist syntax: + done, x done, - item, # Header is skipped', () => {
  const items = parseChecklist('# Group\n+ done\nx also done\n- item\n[ ] boxed');
  assert.deepEqual(items.map((i) => [i.text, i.done]), [['done', true], ['also done', true], ['item', undefined], ['boxed', false]]);
  assert.ok(!texts(items).some((t) => /group/i.test(t)), 'a # Header is a group title, not an item');
});

test('- [ ] lines in a description with no heading give source checklist; a heading wins over them', () => {
  const inline = extractDeterministic({ summary: 's', description: 'Some prose\n- [ ] one\n- [x] two' });
  assert.equal(inline.source, 'checklist');
  assert.equal(inline.confidence, 0.7);
  assert.deepEqual(inline.items.map((i) => [i.text, i.done]), [['one', false], ['two', true]]);
  assert.deepEqual(texts(descriptionChecklist('- [ ] a\n- plain\n- [x] b')), ['a', 'b']);
  const both = extractDeterministic({ summary: 's', description: '## Acceptance Criteria\n- real\n\n- [ ] inline' });
  assert.equal(both.source, 'description', 'the heading wins over the inline checklist');
});

test('a checklist field is used after the description', () => {
  const r = extractDeterministic({ summary: 's', description: 'prose', checklists: [{ id: 'customfield_9', name: 'Checklist', value: '+ one\n- two' }] });
  assert.equal(r.source, 'checklist');
  assert.equal(r.via, 'Checklist');
  assert.deepEqual(texts(r.items), ['one', 'two']);
});

test('nothing found: source none, confidence 0, canDeduce only when there is text', () => {
  const r = extractDeterministic({ summary: 'Add retries', description: '' });
  assert.equal(r.source, 'none');
  assert.equal(r.confidence, 0);
  assert.equal(r.canDeduce, true);
  assert.equal(extractDeterministic({ summary: '  ', description: '' }).canDeduce, false);
});

// --- 5. discoverFields -----------------------------------------------------------------------------------------------------

const F = (id: string, name: string, type?: string): JiraField => ({ id, name, custom: true, ...(type ? { type } : {}) });

test('discoverFields: the exact name beats the loose names; non-custom fields never count', () => {
  const r = discoverFields([F('customfield_3', 'AC'), F('customfield_2', 'Acceptance Criteria'), F('customfield_4', 'Definition of Done'), { id: 'description', name: 'Acceptance Criteria', custom: false }, F('customfield_5', 'Flavour')]);
  assert.deepEqual(r.acceptance.map((f) => f.id), ['customfield_2', 'customfield_3', 'customfield_4']);
  assert.equal(r.ambiguous, false);
});

test('discoverFields: a non-string type ranks lower, and ambiguous is true only on a tie', () => {
  const ranked = discoverFields([F('customfield_1', 'Acceptance Criteria', 'option'), F('customfield_2', 'Acceptance Criteria', 'string')]);
  assert.deepEqual(ranked.acceptance.map((f) => f.id), ['customfield_2', 'customfield_1'], 'the text field beats the picker');
  assert.equal(ranked.ambiguous, false, 'different strength: no tie');
  const tie = discoverFields([F('customfield_1', 'Acceptance Criteria', 'string'), F('customfield_2', 'Acceptance Criteria', 'string')]);
  assert.equal(tie.ambiguous, true);
  assert.equal(discoverFields([F('customfield_1', 'Acceptance Criteria')]).ambiguous, false);
});

test('discoverFields: configured by id or by name; an unknown customfield_N is accepted as given; checklist fields exclude acceptance ones', () => {
  const list = [F('customfield_1', 'Acceptance Criteria'), F('customfield_2', 'Criteria Draft'), F('customfield_7', 'Checklist'), F('customfield_8', 'Acceptance Checklist')];
  const byId = discoverFields(list, 'customfield_2');
  assert.deepEqual(byId.acceptance.map((f) => f.id), ['customfield_2']);
  assert.equal(byId.ambiguous, false);
  assert.deepEqual(discoverFields(list, 'acceptance criteria').acceptance.map((f) => f.id), ['customfield_1'], 'by name, case-insensitive');
  const unknown = discoverFields(list, 'customfield_999');
  assert.deepEqual(unknown.acceptance.map((f) => f.id), ['customfield_999']);
  assert.deepEqual(discoverFields(list).checklist.map((f) => f.id), ['customfield_7', 'customfield_8'].filter((id) => id === 'customfield_7' || discoverFields(list).acceptance.every((a) => a.id !== id)));
  assert.ok(!discoverFields([F('customfield_1', 'Acceptance Criteria Checklist')]).checklist.length, 'a field that is an acceptance field is not also a checklist');
});

// --- 5b. Checklist-plugin fields (Okapya "Checklist for Jira") ---------------------------------------------------------------

const okapya = (id: string, name: string, readOnly = false): JiraField => ({ id, name, custom: true, type: readOnly ? 'string' : 'array', plugin: `com.okapya.jira.checklist:${readOnly ? 'checklistReadOnly' : 'checklist'}` });
const okapyaItems = [
  { name: 'Group', checked: false, isHeader: true, id: 1, rank: 0 },
  { name: 'The matrix covers every table', checked: false, mandatory: true, isHeader: false, id: 2, rank: 1 },
  { name: 'Each row has a documented finding', checked: true, mandatory: true, isHeader: false, id: 3, rank: 2 },
];

test('checklist plugin items ({ name, checked, isHeader }) are read with their done mark; headers are not items', () => {
  for (const parse of [parseFieldValue, parseChecklist]) {
    assert.deepEqual(parse(okapyaItems).map((i) => [i.text, i.done]), [['The matrix covers every table', false], ['Each row has a documented finding', true]], parse.name);
  }
});

test('a read-only checklist proxy is never a field, and its placeholder value is never a criterion', () => {
  const site = [okapya('customfield_12000', 'Acceptance Criteria Checklist (board only)', true), F('customfield_10202', 'Acceptance Criteria (old)', 'string'), okapya('customfield_11100', 'Acceptance Criteria Checklist')];
  const choice = discoverFields(site);
  assert.deepEqual(choice.acceptance.map((f) => f.id), ['customfield_11100', 'customfield_10202'], 'the proxy is left out; the checklist first, the (old) field last');
  assert.equal(choice.ambiguous, false);
  assert.deepEqual(parseFieldValue('Proxy to Checklist Acceptance Criteria Checklist'), []);
  assert.deepEqual(parseChecklist('Proxy to Checklist Acceptance Criteria Checklist'), []);
  const values: Record<string, unknown> = { customfield_12000: 'Proxy to Checklist Acceptance Criteria Checklist', customfield_10202: null, customfield_11100: okapyaItems };
  const r = extractDeterministic({ summary: 's', description: 'prose', fields: choice.acceptance.map((f) => ({ id: f.id, name: f.name, value: values[f.id] })) });
  assert.equal(r.source, 'field');
  assert.equal(r.via, 'Acceptance Criteria Checklist');
  assert.equal(r.items.length, 2);
  // Even with no schema info (an older field list, or the proxy configured by hand), the placeholder value finds nothing.
  const blind = extractDeterministic({ summary: 's', description: 'prose', fields: [{ id: 'customfield_12000', name: 'Acceptance Criteria Checklist (board only)', value: values.customfield_12000 }, { id: 'customfield_11100', name: 'Acceptance Criteria Checklist', value: okapyaItems }] });
  assert.equal(blind.via, 'Acceptance Criteria Checklist');
  assert.deepEqual(blind.tried.map((t) => t.found), [0, 2]);
  // Both filled (a ticket from before the checklist, edited since): the checklist wins over "Acceptance Criteria (old)".
  const both: Record<string, unknown> = { ...values, customfield_10202: '- An old criterion' };
  const r2 = extractDeterministic({ summary: 's', description: 'prose', fields: choice.acceptance.map((f) => ({ id: f.id, name: f.name, value: both[f.id] })) });
  assert.equal(r2.via, 'Acceptance Criteria Checklist');
  assert.deepEqual(r2.items.map((i) => i.text), ['The matrix covers every table', 'Each row has a documented finding']);
});

// --- 6. extractAcceptance and its ports ------------------------------------------------------------------------------------

function spies(answer: (ctx: string) => string[] | undefined, context = 'branch ABC-1') {
  const calls: string[] = [];
  let codeCalls = 0;
  const deducer: AccDeducer = { deduce: async (req) => { calls.push(req.context); return answer(req.context); } };
  const code: CodeIntentSource = { context: async () => { codeCalls += 1; return context; } };
  return { deducer, code, calls, codeCalls: () => codeCalls };
}
const empty = { summary: 'Add retries', description: 'no criteria here' };

test('deduce off, or no deducer: no port is called, canDeduce stays true', async () => {
  const s = spies(() => ['x']);
  const off = await extractAcceptance(empty, { deducer: s.deducer, code: s.code });
  assert.equal(off.source, 'none');
  assert.equal(off.canDeduce, true);
  const noDeducer = await extractAcceptance(empty, { code: s.code }, { deduce: true });
  assert.equal(noDeducer.source, 'none');
  assert.deepEqual(s.calls, [], 'the deducer was never called');
  assert.equal(s.codeCalls(), 0, 'the code port was never called');
});

test('rung 4 then 5: the code rung runs only when 4 found nothing and the context is non-empty', async () => {
  const four = spies(() => ['proposed one']);
  const r4 = await extractAcceptance(empty, { deducer: four.deducer, code: four.code }, { deduce: true });
  assert.equal(r4.source, 'deduced');
  assert.equal(r4.confidence, 0.4);
  assert.equal(four.codeCalls(), 0, 'rung 5 never looked at the code');
  assert.deepEqual(four.calls, ['']);

  const five = spies((ctx) => (ctx ? ['inferred one'] : []));
  const r5 = await extractAcceptance(empty, { deducer: five.deducer, code: five.code }, { deduce: true });
  assert.equal(r5.source, 'code');
  assert.equal(r5.confidence, 0.25);
  assert.deepEqual(five.calls, ['', 'branch ABC-1']);
  assert.deepEqual(r5.tried.map((t) => [t.source, t.found]), [['description', 0], ['deduced', 0], ['code', 1]]);

  const blank = spies(() => [], '   ');
  const r = await extractAcceptance(empty, { deducer: blank.deducer, code: blank.code }, { deduce: true });
  assert.equal(r.source, 'none');
  assert.equal(blank.calls.length, 1, 'an empty code context is not worth a second request');
  assert.equal(r.canDeduce, false);
});

test('a deducer that throws or returns undefined records found 0 and the chain continues', async () => {
  const boom = spies((ctx) => { if (!ctx) throw new Error('model down'); return ['from code']; });
  const r = await extractAcceptance(empty, { deducer: boom.deducer, code: boom.code }, { deduce: true });
  assert.equal(r.source, 'code');
  assert.deepEqual(r.tried.find((t) => t.source === 'deduced'), { source: 'deduced', found: 0 });
  const undef = spies(() => undefined);
  const r2 = await extractAcceptance(empty, { deducer: undef.deducer, code: undef.code }, { deduce: true });
  assert.equal(r2.source, 'none');
  assert.deepEqual(r2.tried.filter((t) => t.source !== 'description').map((t) => [t.source, t.found]), [['deduced', 0], ['code', 0]]);
  const bothThrow = spies(() => { throw new Error('x'); });
  const r3 = await extractAcceptance(empty, { deducer: bothThrow.deducer, code: bothThrow.code }, { deduce: true });
  assert.equal(r3.source, 'none');
  assert.deepEqual(r3.tried.map((t) => t.source), ['description', 'deduced', 'code']);
});

test('a deterministic hit never reaches the deducer, even with deduce on', async () => {
  const s = spies(() => ['x']);
  const r = await extractAcceptance({ summary: 's', description: '## AC\n- real' }, { deducer: s.deducer, code: s.code }, { deduce: true });
  assert.equal(r.source, 'description');
  assert.deepEqual(s.calls, []);
});

// --- 7. parseDeducedCriteria, sourceTag, confidenceLevel -------------------------------------------------------------------

const json = (t: string): unknown => { try { return JSON.parse(t); } catch { return undefined; } };

test('parseDeducedCriteria: JSON criteria, bullets, cap 8, de-dupe, drop short, clip 240, garbage gives []', () => {
  assert.deepEqual(parseDeducedCriteria('{"criteria":["Retries three times","retries three times","ok","Logs each retry"]}', json), ['Retries three times', 'Logs each retry']);
  assert.deepEqual(parseDeducedCriteria('- First thing\n* Second thing\n3. Third thing', json), ['First thing', 'Second thing', 'Third thing']);
  const nine = JSON.stringify({ criteria: Array.from({ length: 9 }, (_, i) => `criterion number ${i}`) });
  assert.equal(parseDeducedCriteria(nine, json).length, 8);
  const clipped = parseDeducedCriteria(JSON.stringify({ criteria: ['y'.repeat(300)] }), json)[0]!;
  assert.equal(clipped.length, 240);
  assert.ok(clipped.endsWith('…'));
  assert.deepEqual(parseDeducedCriteria('nothing useful here, just a sentence', json), []);
  assert.deepEqual(parseDeducedCriteria('{"criteria":[1,null,{"a":1}]}', json), [], 'non-strings are dropped');
});

test('sourceTag trust per source and the confidence boundaries', () => {
  assert.deepEqual((['field', 'description', 'checklist', 'deduced', 'code'] as const).map((s) => sourceTag(s).trust), ['ticket', 'ticket', 'ticket', 'proposed', 'inferred']);
  assert.equal(sourceTag('field', 'Acceptance Criteria').label, 'Field: Acceptance Criteria');
  assert.equal(sourceTag('field').label, 'Ticket field');
  assert.equal(sourceTag('deduced').label, 'Proposed by AI');
  assert.equal(confidenceLevel(0.8), 'high', '0.8 is high (>=)');
  assert.equal(confidenceLevel(0.79), 'medium');
  assert.equal(confidenceLevel(0.5), 'medium', '0.5 is medium (>=)');
  assert.equal(confidenceLevel(0.49), 'low');
  assert.deepEqual([CONFIDENCE.field, CONFIDENCE.description, CONFIDENCE.checklist, CONFIDENCE.deduced, CONFIDENCE.code], [0.95, 0.85, 0.7, 0.4, 0.25]);
  assert.equal(confidenceLevel(CONFIDENCE.description), 'high');
  assert.equal(confidenceLevel(CONFIDENCE.checklist), 'medium');
  assert.equal(confidenceLevel(CONFIDENCE.deduced), 'low');
});
