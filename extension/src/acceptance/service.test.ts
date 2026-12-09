// AcceptanceService over the read-only FakeJira (items 11-13).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira, restIssue } from '../jira/fakeJira.js';
import type { JiraField } from '../jira/types.js';
import type { AccDeducer } from './extract.js';
import { AcceptanceService } from './service.js';
import { STORY_FIELDS } from './story.js';

const FIELDS: JiraField[] = [
  { id: 'customfield_10', name: 'Acceptance Criteria', custom: true },
  { id: 'customfield_11', name: 'Checklist', custom: true },
  { id: 'summary', name: 'Summary', custom: false },
];

function setup(issueFields: Record<string, unknown>, opts: { deducer?: AccDeducer; failFields?: boolean; configured?: string } = {}) {
  const issues: Record<string, ReturnType<typeof restIssue>> = { 'ABC-1': restIssue('ABC-1', issueFields) };
  const jira = new FakeJira({
    fields: FIELDS,
    issues,
    ...(opts.failFields ? { fail: { fields: new Error('HTTP 500') } } : {}),
  });
  const traces: string[] = [];
  const service = new AcceptanceService({ jira, configuredField: () => opts.configured, ...(opts.deducer ? { deducer: opts.deducer } : {}), trace: (l) => traces.push(l) });
  return { jira, service, traces, issues };
}

function countingDeducer(answer: string[] = ['Proposed criterion one']): AccDeducer & { calls: number } {
  const d = { calls: 0, async deduce() { d.calls += 1; return answer; } };
  return d;
}

// --- 11. The read ----------------------------------------------------------------------------------------------------------

test('the issue read asks for STORY_FIELDS plus the discovered field ids, and the field wins', async () => {
  const { jira, service } = setup({ description: '## Acceptance Criteria\n- from description', customfield_10: '* from the field\n* second' });
  const { acc, read } = await service.acceptance('ABC-1');
  assert.deepEqual(jira.of('issue')[0]!.args.fields, [...STORY_FIELDS, 'customfield_10', 'customfield_11']);
  assert.equal(acc.source, 'field');
  assert.deepEqual(acc.items.map((i) => i.text), ['from the field', 'second']);
  assert.equal(read.issue.key, 'ABC-1');
  assert.equal(jira.writes().length, 0, 'reading writes nothing');
});

test('a checklist field is read too, after the description', async () => {
  const { service } = setup({ description: 'plain', customfield_11: '+ one\n- two' });
  const { acc } = await service.acceptance('ABC-1');
  assert.equal(acc.source, 'checklist');
  assert.deepEqual(acc.items.map((i) => i.text), ['one', 'two']);
});

test('a failing fields() still gives a story from the description, and says so in the trace', async () => {
  const { jira, service, traces } = setup({ description: '## Acceptance Criteria\n- only the description' }, { failFields: true });
  const story = await service.story('ABC-1');
  assert.equal(story.criteria.source, 'description');
  assert.deepEqual(jira.of('issue')[0]!.args.fields, [...STORY_FIELDS], 'no discovered ids');
  assert.match(traces.join('\n'), /field list could not be read/);
});

test('without a deducer the "none" answer cannot be deduced', async () => {
  const { service } = setup({ description: 'prose only' });
  const { acc } = await service.acceptance('ABC-1');
  assert.deepEqual([acc.source, acc.canDeduce], ['none', false]);
  const withModel = setup({ description: 'prose only' }, { deducer: countingDeducer() });
  assert.equal((await withModel.service.acceptance('ABC-1')).acc.canDeduce, true);
});

// --- 12. Requested proposals -----------------------------------------------------------------------------------------------

test('deduce false makes NO model call, even when there are no criteria', async () => {
  const d = countingDeducer();
  const { service } = setup({ description: 'prose only' }, { deducer: d });
  await service.acceptance('ABC-1');
  await service.story('ABC-1');
  assert.equal(d.calls, 0);
});

test('a requested proposal is kept for the same text and dropped when the description changes', async () => {
  const d = countingDeducer();
  const { issues, service } = setup({ description: 'prose only' }, { deducer: d });
  const first = await service.acceptance('ABC-1', { deduce: true });
  assert.deepEqual([first.acc.source, d.calls], ['deduced', 1]);
  const again = await service.acceptance('ABC-1');
  assert.deepEqual([again.acc.source, d.calls], ['deduced', 1], 'a re-render reuses it without asking');
  const again2 = await service.acceptance('ABC-1', { deduce: true });
  assert.deepEqual([again2.acc.source, d.calls], ['deduced', 1], 'and asking again for the same text does not repeat the request');
  // The text changes: the kept proposal no longer applies.
  issues['ABC-1'] = restIssue('ABC-1', { description: 'a different story now' });
  const changed = await service.acceptance('ABC-1');
  assert.equal(changed.acc.source, 'none', 'the old proposal is dropped');
  const redo = await service.acceptance('ABC-1', { deduce: true });
  assert.deepEqual([redo.acc.source, d.calls], ['deduced', 2]);
});

test('a proposal for one ticket is not shown on another', async () => {
  const d = countingDeducer();
  const jira = new FakeJira({ fields: FIELDS, issues: { 'ABC-1': restIssue('ABC-1', { description: 'same words' }), 'ABC-2': restIssue('ABC-2', { description: 'same words' }) } });
  const service = new AcceptanceService({ jira, configuredField: () => undefined, deducer: d });
  await service.acceptance('ABC-1', { deduce: true });
  assert.equal((await service.acceptance('ABC-2')).acc.source, 'none');
});

test('a ticket that has its own criteria never asks the model, even with deduce on', async () => {
  const d = countingDeducer();
  const { service } = setup({ description: '## AC\n- real one' }, { deducer: d });
  const { acc } = await service.acceptance('ABC-1', { deduce: true });
  assert.deepEqual([acc.source, d.calls], ['description', 0]);
});

// --- 13. doubleCheckStory --------------------------------------------------------------------------------------------------

test('doubleCheckStory carries the deterministic criteria, the text and the related PRs', async () => {
  const { service } = setup({ summary: 'Add retries', description: '## Acceptance Criteria\n- retries three times\n- logs each retry' });
  const prs = [{ number: 5, title: 'WIP retries', repo: 'acme/widget-api' }];
  const story = await service.doubleCheckStory('ABC-1', prs);
  assert.equal(story.key, 'ABC-1');
  assert.equal(story.summary, 'Add retries');
  assert.deepEqual(story.criteria.map((c) => c.text), ['retries three times', 'logs each retry']);
  assert.deepEqual(story.relatedPrs, prs);
  assert.deepEqual((await service.doubleCheckStory('ABC-1')).relatedPrs, []);
});
