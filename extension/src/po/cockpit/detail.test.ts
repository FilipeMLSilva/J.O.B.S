// What the focus panel reads about a ticket: the template's sections from the description, the lifecycle stage from the labels, the activity from
// comments and changes, the change by someone with the facts it carries. Over a fake Jira; nothing here writes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memento } from '../actions/fakes.js';
import { DEFAULT_PO_LIFECYCLE } from '../actions/lifecycleConfig.js';
import { PoLocalState } from '../actions/state.js';
import { DraftBook } from '../tracker/drafts.js';
import { demoTracker, DEMO_NOW } from './demo.js';
import { contextRows, lifecycleStage, parseSections, questionOf, readDetail, type DetailDeps } from './detail.js';

const deps = (issue: Record<string, unknown> | undefined, history?: unknown, over: Partial<DetailDeps> = {}): DetailDeps => ({
  jira: {
    issue: async () => {
      if (!issue) throw new Error('404');
      return issue;
    },
    ...(history ? { history: async () => history } : {}),
  },
  state: new PoLocalState(memento(), () => DEMO_NOW - 3_600_000),
  drafts: new DraftBook(memento(), () => 1),
  changes: { get: async () => undefined },
  lifecycle: () => DEFAULT_PO_LIFECYCLE,
  now: () => DEMO_NOW,
  me: () => ({ name: 'plovelace', displayName: 'P. Owner' }),
  ...over,
});
const item = (key: string) => demoTracker().needsYou.find((i) => i.key === key)!;

test('sections: What / Why / Edge cases / Acceptance criteria are read under their headings (markdown, Jira wiki, bold), the rest is kept', () => {
  const s = parseSections('Intro line\n## What\nPart payments are rounded.\n\nh2. Why\nFinance wants cents to add up.\n*Edge cases*\n- a guest order\n- a gift card\nAcceptance criteria:\n1. Parts add up\n2. VAT per line');
  assert.equal(s.what, 'Part payments are rounded.');
  assert.equal(s.why, 'Finance wants cents to add up.');
  assert.equal(s.edge, '- a guest order\n- a gift card');
  assert.equal(s.accs, '1. Parts add up\n2. VAT per line');
  assert.equal(s.rest, 'Intro line');
});

// Four stages (Drafts, Refine by Devs, Refined, Ready): the tag is Refine by Devs, Ready is the label or a board's Ready status, anything else is Refined
test('lifecycle stage: from the labels (or the status in statuses mode); backlog-ready (or a Ready status) is every stage done; the tag wins', () => {
  const lc = DEFAULT_PO_LIFECYCLE;
  assert.equal(lifecycleStage([], 'Backlog', lc), 2);
  assert.equal(lifecycleStage(['refine-by-devs'], 'Backlog', lc), 1);
  assert.equal(lifecycleStage(['po-check'], 'Backlog', lc), 2, 'no PO check stage by default');
  assert.equal(lifecycleStage(['Backlog-Ready', 'po-check'], 'Backlog', lc), 4);
  assert.equal(lifecycleStage(['refine-by-devs', 'backlog-ready'], 'Backlog', lc), 1, 'the refine tag wins over ready');
  assert.equal(lifecycleStage([], 'Prioritized', lc, new Set(['prioritized'])), 4, "the board's Ready column is Ready");
  assert.equal(lifecycleStage([], 'Ready to Do', { mode: 'statuses', refineByDevs: 'x', poCheck: 'y', backlogReady: 'ready to do' }), 4);
});

test('a ticket: header facts, template sections, activity newest first, the last comment of someone else as the question; an unreadable ticket is undefined', async () => {
  const raw = {
    key: 'BILL-14',
    fields: {
      summary: 'Invoice rounding',
      status: { name: 'Selected for refinement', statusCategory: { key: 'indeterminate' } },
      issuetype: { name: 'Story' },
      labels: ['billing', 'refine-by-devs'],
      components: [{ name: 'Billing service' }],
      priority: { name: 'High' },
      reporter: { displayName: 'A. Lovelace' },
      project: { key: 'BILL', name: 'Billing' },
      parent: { key: 'BILL-3', fields: { summary: 'Payments' } },
      description: '## What\nRound each line.\n## Why\nCents must add up.\n## Acceptance criteria\n- parts add up',
      comment: {
        comments: [
          { author: { displayName: 'A. Lovelace' }, body: 'Finance wants the cents to add up.', created: new Date(DEMO_NOW - 3_600_000).toISOString() },
          { author: { displayName: 'G. Hopper' }, body: 'Round each line, or only the total?', created: new Date(DEMO_NOW - 9 * 60_000).toISOString() },
          { author: { displayName: 'P. Owner' }, body: 'Looking.', created: new Date(DEMO_NOW - 2 * 3_600_000).toISOString() },
        ],
      },
    },
  };
  const d = (await readDetail(deps(raw), item('BILL-14')))!;
  assert.equal(d.title, 'Invoice rounding');
  assert.deepEqual([d.issueType, d.status, d.statusTone, d.epic, d.person, d.priority], ['Story', 'Selected for refinement', 'blue', 'BILL-3 Payments', 'A. Lovelace', 'High']);
  assert.deepEqual(d.labels, ['billing', 'refine-by-devs']);
  assert.equal(d.stage, 1, 'the refine tag is stage 1 (Refine by Devs)');
  assert.deepEqual([d.what, d.why, d.accs], ['Round each line.', 'Cents must add up.', ['parts add up']]);
  assert.deepEqual(d.activity.map((a) => a.who), ['G. Hopper', 'A. Lovelace', 'P. Owner']);
  assert.equal(d.activity[0]!.when, '9 m');
  assert.deepEqual(d.question, { text: 'Round each line, or only the total?', waiting: 'G. Hopper is waiting · 9 m', suggestions: [] });
  assert.equal(d.intent, undefined, 'no validation is invented');
  assert.equal(d.research, undefined, 'no research run is invented');
  assert.equal(await readDetail(deps(undefined), item('BILL-14')), undefined);
});

test('a change by someone: the change is found in the changelog and the card carries only the facts of the change', async () => {
  const history = { changelog: { histories: [{ id: '10042', author: { displayName: 'G. Hopper' }, created: new Date(DEMO_NOW - 3_600_000).toISOString(), items: [{ field: 'description', fromString: 'up to 140 characters', toString: 'up to 200 characters' }] }] } };
  const it = { ...item('SHOP-41'), key: 'SHOP-33', decision: { id: 'po-change:SHOP-33:10042-0', key: 'SHOP-33', text: 'x', kind: 'po-change' as const, options: [] } };
  const d = (await readDetail(deps({ key: 'SHOP-33', fields: { summary: 'Gift message limit', status: { name: 'Ready' }, labels: [] } }, history), it))!;
  assert.equal(d.change?.changeId, '10042-0');
  assert.deepEqual([d.change?.by, d.change?.before, d.change?.after, d.change?.ago], ['G. Hopper', 'up to 140 characters', 'up to 200 characters', '1 h']);
  // Finish (ON PURPOSE): the card now carries all five rows the frame draws (History, Changed, Size, ACCs, Intent); S1 had two because the agent could not judge the rest.
  assert.deepEqual(d.change?.found.map((f) => f.label), ['History', 'Changed', 'Size', 'ACCs', 'Intent']);
  assert.equal(d.question, undefined, 'a change is not a question');
  assert.match(contextRows({ id: 'a', key: 'K-1', field: 'summary', by: 'X', before: 'abc', after: 'abd', at: DEMO_NOW }, DEMO_NOW)[1]!.text, /few characters/);
});

test('the question of a comment is the sentence that asks', () => {
  assert.equal(questionOf('Part payments split one invoice across two charges. Round each line, or only the total? Thanks.'), 'Round each line, or only the total?');
  assert.equal(questionOf('No question mark here'), 'No question mark here');
});

test('a draft (Ticket #n): read from the draft book, not Jira; no Jira call is made', async () => {
  let called = 0;
  const base = deps({});
  base.jira = {
    issue: async () => {
      called++;
      return {};
    },
  };
  const d = (await readDetail(base, { ...item('SHOP-41'), key: 'Ticket #7', project: 'BILL' }))!;
  assert.equal(called, 0);
  assert.equal(d.stage, 0);
  assert.match(d.status!, /not in Jira yet/);
});
