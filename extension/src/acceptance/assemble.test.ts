// The one assembly of acceptance criteria, shared by the cockpit's Criteria tab and the pipeline's checker.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira, restIssue } from '../jira/fakeJira.js';
import type { JiraField } from '../jira/types.js';
import { assembleCriteria, checkerLines } from './assemble.js';
import { MemoryConfirmedStore } from './confirmed.js';
import { accId, type AccDeducer, type AccResult } from './extract.js';
import { AcceptanceService } from './service.js';

const FIELDS: JiraField[] = [{ id: 'customfield_10', name: 'Acceptance Criteria', custom: true }];

function acc(source: AccResult['source'], texts: string[], confirmed?: boolean): AccResult {
  return { source, confidence: 0.5, items: texts.map((text) => ({ id: accId(text), text })), tried: [], canDeduce: false, ...(confirmed ? { confirmed } : {}) };
}

test('field, description and checklist criteria are used as written', () => {
  for (const s of ['field', 'description', 'checklist'] as const) {
    const a = assembleCriteria(acc(s, ['one', 'two']), 'Title');
    assert.equal(a.source, s);
    assert.deepEqual(a.items.map((i) => i.text), ['one', 'two']);
  }
});

test('deduced and code criteria are used only once confirmed; otherwise the ticket itself', () => {
  for (const s of ['deduced', 'code'] as const) {
    const un = assembleCriteria(acc(s, ['guess']), 'Add a health check');
    assert.equal(un.source, 'fallback');
    assert.deepEqual(un.items.map((i) => i.text), ["Add a health check (the ticket's own request)"]);
    const yes = assembleCriteria(acc(s, ['guess'], true), 'Add a health check');
    assert.equal(yes.source, s);
    assert.equal(yes.confirmed, true);
    assert.deepEqual(yes.items.map((i) => i.text), ['guess']);
  }
});

test('nothing, or no result at all, falls back to one criterion', () => {
  assert.equal(assembleCriteria(acc('none', []), 'T').source, 'fallback');
  assert.equal(assembleCriteria(undefined, '  Do   it ').items[0]!.text, "Do it (the ticket's own request)");
});

test('checker labels are positional ACC-n, and a label the ticket wrote itself is not doubled', () => {
  const items = acc('description', ['ACC-7: seven', 'plain', 'acc_9. nine']).items;
  assert.deepEqual(checkerLines(items), ['ACC-1: seven', 'ACC-2: plain', 'ACC-3: nine']);
  assert.deepEqual(checkerLines(items), checkerLines(items), 'stable for the same list');
});

function setup(issueFields: Record<string, unknown>, deducer?: AccDeducer) {
  const jira = new FakeJira({ fields: FIELDS, issues: { 'ABC-1': restIssue('ABC-1', issueFields) } });
  const confirmed = new MemoryConfirmedStore();
  const service = new AcceptanceService({ jira, configuredField: () => undefined, confirmed, ...(deducer ? { deducer } : {}) });
  return { service, confirmed };
}

test('the Criteria tab and the checker get the SAME list for the same ticket (written criteria)', async () => {
  const { service } = setup({ summary: 'Health', description: '## Acceptance Criteria\n- alpha\n- beta' });
  const tab = (await service.story('ABC-1')).criteria.rows.map((r) => r.id);
  const checker = (await service.criteriaFor('ABC-1')).items.map((i) => i.id);
  assert.deepEqual(checker, tab);
  assert.equal(tab.length, 2);
});

test('proposed criteria: shown on the tab, NOT checked until confirmed; after confirming both agree', async () => {
  const deducer: AccDeducer = { async deduce() { return ['Proposed one', 'Proposed two']; } };
  const { service } = setup({ summary: 'Health', description: 'no list here' }, deducer);
  await service.story('ABC-1', {}, { deduce: true });
  const before = await service.story('ABC-1');
  assert.equal(before.criteria.actions.needsConfirmation, true);
  assert.equal(before.criteria.rows.length, 2);
  const unconfirmed = await service.criteriaFor('ABC-1');
  assert.equal(unconfirmed.source, 'fallback', 'not confirmed: the checker does not verify a guess');
  assert.deepEqual(await service.confirm('ABC-1'), { status: 'confirmed', count: 2 });
  const after = await service.story('ABC-1');
  assert.equal(after.criteria.actions.needsConfirmation, false);
  assert.equal(after.criteria.caution, undefined);
  const checker = await service.criteriaFor('ABC-1');
  assert.equal(checker.source, 'deduced');
  assert.deepEqual(checker.items.map((i) => i.id), after.criteria.rows.map((r) => r.id));
  assert.deepEqual(checker.lines, ['ACC-1: Proposed one', 'ACC-2: Proposed two']);
});

test('a confirmation is void once the ticket text changes, and confirm with nothing proposed says so', async () => {
  const deducer: AccDeducer = { async deduce() { return ['Proposed one']; } };
  const { service } = setup({ summary: 'Health', description: 'no list' }, deducer);
  assert.deepEqual(await service.confirm('ABC-1'), { status: 'nothing', count: 0 });
  await service.story('ABC-1', {}, { deduce: true });
  await service.confirm('ABC-1');
  const other = setup({ summary: 'Health', description: 'edited text' }, deducer);
  const record = [...(await (async () => { const s = setup({ summary: 'Health', description: 'no list' }, deducer); await s.service.story('ABC-1', {}, { deduce: true }); await s.service.confirm('ABC-1'); return s.confirmed.records.values(); })())][0]!;
  await other.confirmed.set('ABC-1', record);
  assert.equal((await other.service.criteriaFor('ABC-1')).source, 'fallback');
});

test('A Bug\'s title is the defect, not the behaviour to build: its fallback criterion asks that the bug no longer happens', () => {
  const title = '[SHOP] Back from the cart view leads to the home page instead of the item page';
  assert.equal(assembleCriteria(undefined, title, 'Bug').items[0]!.text, `The reported bug no longer happens: "${title}" (the ticket's title describes what is wrong, not what to build)`);
  assert.match(assembleCriteria(undefined, title).items[0]!.text, /^The reported bug no longer happens/, 'no type: the title reads as a defect');
  assert.equal(assembleCriteria(undefined, 'Show the cart view instead of the list', 'Story').items[0]!.text, "Show the cart view instead of the list (the ticket's own request)", 'a Story by its type is a request, whatever its words');
  assert.equal(assembleCriteria(undefined, 'Add a health check').items[0]!.text, "Add a health check (the ticket's own request)");
});
