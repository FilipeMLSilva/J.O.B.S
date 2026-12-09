// The story-first view model (items 8-10): reading the issue, the "Before you start" hints and the Criteria tab data.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JiraRawIssue } from '../jira/types.js';
import type { DoubleCheckResult } from './doubleCheck.js';
import { summarize } from './doubleCheck.js';
import type { AccResult } from './extract.js';
import { CONFIDENCE } from './extract.js';
import { buildCriteriaTab, buildStartHints, buildTicketStory, readStoryIssue, type StoryIssue } from './story.js';

const acc = (source: AccResult['source'], texts: string[] = [], extra: Partial<AccResult> = {}): AccResult => ({
  source,
  confidence: source === 'none' ? 0 : CONFIDENCE[source],
  items: texts.map((text, i) => ({ id: `id${i + 1}`, text })),
  tried: [],
  canDeduce: false,
  ...extra,
});

function check(over: Partial<DoubleCheckResult> = {}, open = 0): DoubleCheckResult {
  return {
    key: 'ABC-1',
    storyHash: 'h',
    at: 1000,
    findings: [],
    preview: { areas: [], files: [], relatedPrs: [], untestable: [] },
    testPlan: [],
    summary: summarize(open),
    startAnyway: true,
    questionsComment: '',
    ...over,
  };
}

// --- 8. readStoryIssue -----------------------------------------------------------------------------------------------------

test('readStoryIssue reads the nested REST shape: type, reporter displayName, null assignee, parent key, url', () => {
  const raw: JiraRawIssue = {
    key: 'ABC-7',
    url: 'https://jira.example.test/browse/ABC-7',
    fields: {
      summary: 'Add retries',
      description: 'Some text',
      status: { name: 'To Do' },
      issuetype: { name: 'Story' },
      reporter: { displayName: 'Rita R', name: 'rita' },
      assignee: null,
      labels: ['backend', { name: 'api' }],
      parent: { key: 'ABC-1' },
    },
  };
  const s = readStoryIssue(raw);
  assert.deepEqual(s, {
    key: 'ABC-7',
    summary: 'Add retries',
    type: 'Story',
    status: 'To Do',
    reporter: 'Rita R',
    assignee: null,
    description: 'Some text',
    url: 'https://jira.example.test/browse/ABC-7',
    parent: 'ABC-1',
    labels: ['backend', 'api'],
  });
});

test('readStoryIssue reads the flat shape, and defaults when fields are missing', () => {
  const flat = readStoryIssue({ key: 'ABC-8', summary: 'Flat', description: 'd', status: 'Done', issuetype: { name: 'Bug' }, assignee: { displayName: 'Al A' }, labels: ['x'] } as JiraRawIssue);
  assert.equal(flat.summary, 'Flat');
  assert.equal(flat.status, 'Done');
  assert.equal(flat.type, 'Bug');
  assert.equal(flat.assignee, 'Al A');
  assert.equal(flat.reporter, 'unknown');
  assert.equal(flat.parent, undefined);
  assert.ok(!('url' in flat) && !('parent' in flat));
  const bare = readStoryIssue({ key: 'ABC-9' } as JiraRawIssue);
  assert.deepEqual([bare.type, bare.status, bare.reporter, bare.assignee, bare.summary], ['Issue', 'Unknown', 'unknown', null, '']);
});

// --- 9. buildStartHints ----------------------------------------------------------------------------------------------------

test('hints are ordered large, then normal, then small, ties keep their order', () => {
  const hints = buildStartHints(acc('none', [], { canDeduce: true }), {
    refine: { state: 'open', open: 2, label: '' },
    relatedPrs: [{ number: 5, title: 'Add retries', repo: 'acme/widget-api' }],
  });
  assert.deepEqual(hints.map((h) => h.size), ['large', 'normal', 'normal', 'small']);
  assert.deepEqual(hints.map((h) => h.id), ['refine-open', 'no-criteria', 'pr-acme/widget-api#5', 'double-check-offer']);
});

test('open questions are large and ask for attention, singular and plural', () => {
  const [one] = buildStartHints(acc('field', ['a']), { refine: { state: 'open', open: 1, label: '' } });
  assert.deepEqual([one!.kind, one!.level, one!.size, one!.action, one!.text], ['questions', 'attention', 'large', 'answer-questions', '1 open question from the backlog refinement']);
  assert.match(buildStartHints(acc('field', ['a']), { refine: { state: 'open', open: 3, label: '' } })[0]!.text, /^3 open questions /);
});

test('not refined offers refine; refined adds nothing', () => {
  const hints = buildStartHints(acc('field', ['a']), { refine: { state: 'not-refined', open: 0, label: '' } });
  const h = hints.find((x) => x.id === 'not-refined')!;
  assert.deepEqual([h.action, h.level, h.size], ['refine', 'info', 'normal']);
  assert.ok(!buildStartHints(acc('field', ['a']), { refine: { state: 'refined', open: 0, label: '' } }).some((x) => x.kind === 'not-refined' || x.kind === 'questions'));
});

test('no criteria offers propose-criteria only when the model can deduce', () => {
  assert.equal(buildStartHints(acc('none', [], { canDeduce: true })).find((h) => h.id === 'no-criteria')!.action, 'propose-criteria');
  const no = buildStartHints(acc('none', [], { canDeduce: false })).find((h) => h.id === 'no-criteria')!;
  assert.equal(no.action, undefined);
  assert.ok(!('action' in no));
});

test('proposed and inferred criteria show the caution hint; the ticket\'s own do not', () => {
  assert.match(buildStartHints(acc('deduced', ['a'])).find((h) => h.id === 'proposed')!.text, /proposed by AI/);
  assert.match(buildStartHints(acc('code', ['a'])).find((h) => h.id === 'proposed')!.text, /inferred from the code/);
  for (const s of ['field', 'description', 'checklist'] as const) assert.ok(!buildStartHints(acc(s, ['a'])).some((h) => h.id === 'proposed'), s);
});

test('one hint per related PR, each with an open-pr action and its ref', () => {
  const hints = buildStartHints(acc('field', ['a']), {
    relatedPrs: [{ number: 5, title: 'One', repo: 'acme/widget-api' }, { number: 9, title: 'Two', repo: 'acme/web' }],
  });
  const prs = hints.filter((h) => h.kind === 'related-pr');
  assert.deepEqual(prs.map((h) => [h.action, h.ref]), [['open-pr', { repo: 'acme/widget-api', number: 5 }], ['open-pr', { repo: 'acme/web', number: 9 }]]);
});

test('a cached double-check replaces the offer: questions large and yellow, clear small and green', () => {
  const warn = buildStartHints(acc('field', ['a']), { doubleCheck: check({}, 2) });
  assert.ok(!warn.some((h) => h.id === 'double-check-offer'));
  assert.deepEqual([warn[0]!.id, warn[0]!.kind, warn[0]!.level, warn[0]!.size, warn[0]!.text], ['double-check', 'questions', 'attention', 'large', '2 open questions']);
  const good = buildStartHints(acc('field', ['a']), { doubleCheck: check() }).find((h) => h.id === 'double-check')!;
  assert.deepEqual([good.kind, good.level, good.size, good.text], ['clear', 'good', 'small', 'Clear to start']);
  const offer = buildStartHints(acc('field', ['a'])).find((h) => h.id === 'double-check-offer')!;
  assert.deepEqual([offer.action, offer.size], ['double-check', 'small']);
});

// --- 10. buildCriteriaTab --------------------------------------------------------------------------------------------------

test('rows carry the test line, the untestable reason and the questions of their own criterion; general questions are the criterion-less ones', () => {
  const dc = check({
    testPlan: [{ criterionId: 'id1', line: 'Run it once' }],
    preview: { areas: [], files: [], relatedPrs: [], untestable: [{ criterionId: 'id2', text: 'b', why: 'too vague' }, { text: 'x', why: 'no id' }] },
    findings: [
      { kind: 'ambiguity', criterionId: 'id1', text: 'What is "once"?', from: 'model' },
      { kind: 'edge-case', text: 'What if the queue is empty?', from: 'checker' },
    ],
  }, 2);
  const tab = buildCriteriaTab('ABC-1', acc('field', ['first', 'second'], { via: 'Acceptance Criteria' }), dc);
  assert.deepEqual(tab.rows[0], { id: 'id1', text: 'first', testLine: 'Run it once', questions: ['What is "once"?'] });
  assert.deepEqual(tab.rows[1], { id: 'id2', text: 'second', untestable: 'too vague', questions: [] });
  assert.deepEqual(tab.generalQuestions, ['What if the queue is empty?']);
  assert.deepEqual(tab.doubleCheck, { at: 1000, open: 2, label: '2 open questions' });
  assert.equal(buildCriteriaTab('ABC-1', acc('field', ['first'])).doubleCheck, undefined);
});

test('the headline reads per source, with singular and plural', () => {
  const head = (source: AccResult['source'], n: number, via?: string): string => buildCriteriaTab('K', acc(source, Array.from({ length: n }, (_, i) => `c${i}`), via ? { via } : {})).headline;
  assert.equal(head('field', 4, 'Acceptance Criteria'), '4 criteria from the Acceptance Criteria field');
  assert.equal(head('field', 1, 'Acceptance Criteria'), '1 criterion from the Acceptance Criteria field');
  assert.equal(head('description', 2), '2 criteria from the description');
  assert.equal(head('checklist', 1), '1 checklist item');
  assert.equal(head('checklist', 3), '3 checklist items');
  assert.equal(head('deduced', 1), '1 proposed criterion');
  assert.equal(head('code', 2), '2 criteria inferred from the code');
  assert.equal(head('none', 0), 'No acceptance criteria written down');
});

test('caution only for proposed and inferred; propose only for none plus canDeduce; needsConfirmation for deduced and code', () => {
  for (const s of ['field', 'description', 'checklist'] as const) {
    const t = buildCriteriaTab('K', acc(s, ['a']));
    assert.equal(t.caution, undefined, s);
    assert.equal(t.actions.needsConfirmation, false, s);
    assert.equal(t.actions.propose, false, s);
  }
  for (const s of ['deduced', 'code'] as const) {
    const t = buildCriteriaTab('K', acc(s, ['a']));
    assert.ok(t.caution, s);
    assert.equal(t.actions.needsConfirmation, true, s);
    assert.equal(t.actions.propose, false, s);
  }
  assert.equal(buildCriteriaTab('K', acc('none', [], { canDeduce: true })).actions.propose, true);
  assert.equal(buildCriteriaTab('K', acc('none', [], { canDeduce: false })).actions.propose, false);
  const none = buildCriteriaTab('K', acc('none'));
  assert.deepEqual([none.empty, none.tag, none.confidenceLevel], [true, undefined, 'low']);
});

test('confidence and the "where I looked" list', () => {
  const tab = buildCriteriaTab('K', acc('description', ['a'], { via: 'AC', tried: [{ source: 'field', found: 0, via: 'Acceptance Criteria' }, { source: 'description', found: 1, via: 'AC' }] }));
  assert.equal(tab.confidenceLevel, 'high');
  assert.deepEqual(tab.looked, [{ label: 'the Acceptance Criteria field (Acceptance Criteria)', found: 0 }, { label: 'the description (AC)', found: 1 }]);
});

test('buildTicketStory joins the issue, the criteria tab and the hints', () => {
  const issue: StoryIssue = { key: 'ABC-1', summary: 'S', type: 'Story', status: 'To Do', reporter: 'R', assignee: null, description: 'D', labels: [], parent: 'ABC-0' };
  const dc = check();
  const story = buildTicketStory(issue, acc('field', ['a']), { doubleCheck: dc });
  assert.deepEqual([story.key, story.summary, story.parent, story.criteria.rows.length, story.doubleCheck === dc], ['ABC-1', 'S', 'ABC-0', 1, true]);
  assert.ok(story.beforeYouStart.some((h) => h.id === 'double-check'));
  assert.ok(!('url' in story));
});
