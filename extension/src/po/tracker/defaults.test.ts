//

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { exposedSkip, labOnlyPath } from '../../testLabOnly.js';
import type { WorkRecord } from '../../cockpit/ledger.js';
import { FakeJira } from '../../jira/fakeJira.js';
import type { JiraRawIssue } from '../../jira/types.js';
import { DAY_MS } from '../../queue/states.js';
import { DEFAULT_PO_LIFECYCLE, lifecycleFrom } from '../actions/lifecycleConfig.js';
import { DEFAULT_LIFECYCLE, memento, poRig } from '../actions/fakes.js';
import { CreationBook, DraftNumbers } from './creations.js';
import { scopeJql, type TrackerContext } from './jira.js';
import { readTracker } from './sources.js';
import { assertWired } from '../../testWired.js';

const NOW = Date.UTC(2026, 9, 29, 12, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();
const me = { name: 'alice', displayName: 'Alice A' };
const PRIORITIES = ['Highest', 'High', 'Medium', 'Low'];
const ctx = (): TrackerContext => ({ now: NOW, me, lifecycle: DEFAULT_LIFECYCLE, staleDays: 5, priorities: PRIORITIES, changeKept: () => false });

function raw(key: string, o: { reporter?: string; updated?: number; comments?: { id: string; author: string; body: string; at: number }[] } = {}): JiraRawIssue {
  return {
    key,
    fields: {
      summary: `Summary of ${key}`,
      status: { name: 'To Do', statusCategory: { key: 'new' } },
      priority: { name: 'Medium' },
      issuetype: { name: 'Story' },
      labels: [],
      project: { key: key.replace(/-\d+$/, '') },
      reporter: { name: o.reporter ?? 'ghopper', displayName: o.reporter === 'alice' ? 'Alice A' : 'G. Hopper' },
      created: iso(NOW - 30 * DAY_MS),
      updated: iso(o.updated ?? NOW - DAY_MS),
      issuelinks: [],
      comment: { comments: (o.comments ?? []).map((c) => ({ id: c.id, body: c.body, created: iso(c.at), author: { name: 'ghopper', displayName: c.author } })) },
    },
  };
}

const agent = (key: string): WorkRecord => ({ id: `a-${key}`, kind: 'agent', title: `T ${key}`, key, agent: 'refine', status: 'running', startedAt: NOW - 1000, updatedAt: NOW });

// The PO check label is off (empty) by default; setting it turns the stage back on
test('the lifecycle labels are refine-by-devs, (no PO check) and backlog-ready in the code and in package.json, and each is configurable', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties?: Record<string, { default?: unknown }> }[] | { properties: Record<string, { default?: unknown }> } } };
  const conf = Array.isArray(pkg.contributes.configuration) ? pkg.contributes.configuration : [pkg.contributes.configuration];
  const props: Record<string, { default?: unknown }> = Object.assign({}, ...conf.map((c) => c.properties ?? {}));
  assert.deepEqual(
    [DEFAULT_PO_LIFECYCLE.refineByDevs, DEFAULT_PO_LIFECYCLE.poCheck, DEFAULT_PO_LIFECYCLE.backlogReady],
    ['refine-by-devs', '', 'backlog-ready'],
  );
  assert.deepEqual(
    ['refineByDevs', 'poCheck', 'backlogReady'].map((k) => props[`jobs.po.lifecycle.labels.${k}`]?.default),
    ['refine-by-devs', '', 'backlog-ready'],
  );
  assert.equal(DEFAULT_PO_LIFECYCLE.mode, 'labels');
  const custom = lifecycleFrom(<T>(k: string): T | undefined => (({ 'lifecycle.labels.refineByDevs': 'needs-devs', 'lifecycle.labels.poCheck': 'po-ok', 'lifecycle.labels.backlogReady': 'ready' }) as Record<string, unknown>)[k] as T | undefined);
  assert.deepEqual([custom.refineByDevs, custom.poCheck, custom.backlogReady], ['needs-devs', 'po-ok', 'ready']);
});

test('scope: only the configured projects, and only what the person reported, is mentioned on, or created through J.O.B.S', () => {
  const jql = scopeJql(['SHOP'], me, ['SHOP-77'])!;
  assert.match(jql, /^project in \(SHOP\) AND \(/);
  const conditions = /AND \((.*)\) ORDER BY/.exec(jql)![1]!.split(' OR ');
  assert.deepEqual(conditions, ['reporter = currentUser()', 'comment ~ "\\\\[\\\\~alice\\\\]"', 'description ~ "\\\\[\\\\~alice\\\\]"', 'key in (SHOP-77)'], 'nothing else widens it (no assignee, no whole project)');
  assert.equal(scopeJql([], me, ['SHOP-77']), undefined, 'no project, nothing tracked');
});

test('Needs you holds a ticket the person reported or is mentioned on, plus others\' changes on it; a backlog ticket that is not theirs is Watching only', async () => {
  const mine = raw('SHOP-1', { reporter: 'alice', comments: [{ id: '1', author: 'G. Hopper', body: 'Is 7 days right?', at: NOW - DAY_MS }] });
  const theirs = raw('SHOP-2', { reporter: 'ghopper', comments: [{ id: '2', author: 'G. Hopper', body: 'Is 5 days right?', at: NOW - DAY_MS }] });
  const jira = new FakeJira({
    // the scope query answers with what the person reported / is mentioned on; the board's backlog is read by key
    search: (q) => (/^project in/.test(q.jql) ? [mine] : [mine, theirs]),
    boards: [{ id: 7, name: 'SHOP board', type: 'scrum' }],
    boardConfigs: { 7: { filterId: '', statusIds: [] } },
    backlogs: { 7: ['SHOP-1', 'SHOP-2'] },
    priorities: PRIORITIES.map((name, i) => ({ id: String(i), name })),
  });
  const rig = poRig();
  const m = memento();
  const view = await readTracker({
    jira,
    projects: () => ['SHOP'],
    creations: new CreationBook(m, new DraftNumbers(m)),
    ledger: () => [agent('SHOP-1'), agent('SHOP-2')],
    context: ctx,
    state: rig.state,
    watching: { hiddenTypes: () => [] },
  });
  assert.deepEqual(view.needsYou.map((i) => [i.key, i.kind]), [['SHOP-1', 'developer-question']], 'the person\'s ticket, with another person\'s comment on it');
  assert.deepEqual(view.watching.map((i) => i.key), ['SHOP-2'], 'everything else on the backlog is Watching');
  assert.equal(view.running.some((i) => i.key === 'SHOP-2'), false, 'an agent on a ticket that is only Watching does not make it Running');
});

test('Running holds an agent on a ticket of the person\'s scope, and a draft in creation', async () => {
  const mine = raw('SHOP-3', { reporter: 'alice' });
  const jira = new FakeJira({ search: () => [mine], priorities: PRIORITIES.map((name, i) => ({ id: String(i), name })) });
  const m = memento();
  const creations = new CreationBook(m, new DraftNumbers(m));
  creations.start('ticket', 'A draft', 'SHOP');
  const view = await readTracker({ jira, projects: () => ['SHOP'], creations, ledger: () => [agent('SHOP-3')], context: ctx, state: poRig().state });
  assert.deepEqual(view.running.map((i) => i.key).sort(), ['SHOP-3', 'Ticket #1']);
});

// The lab's TODO file must be THERE in the lab. Only the exposed source copy (marked by SOURCE-NOTES.md at its root, written by
// scripts/stage-source.mjs; the lab has none) leaves it out, and there the check is SKIPPED, visibly. Before, a missing file passed asserting nothing.
const TODO_FILE = labOnlyPath('todo230');

test('the lab TODO file records that Dev "Needs refinement" follows the tag', { skip: exposedSkip('todo230') }, () => {
  assert.ok(existsSync(TODO_FILE), 'TODO-2.3.0.md must exist in the lab: a missing file is a failure, not a pass');
  assert.match(readFileSync(TODO_FILE, 'utf8'), /Dev "Needs refinement" follows the tag/);
});

test('Dev\'s "Needs refinement follows the tag" is built (S4); in S0 this test said it was not', () => {
  // ON PURPOSE: the decision (TODO section 3) is built: Dev's queue reads the Refine by Devs rule, with the lab's default label, and not the checker's findings.
  const dev = readFileSync(join(__dirname, '..', '..', 'queue', 'states.ts'), 'utf8');
  assertWired(dev, ['DEFAULT_REFINE_RULE', 'labels', 'refine-by-devs']);
  assert.match(dev, /carriesRefineTag\(t, ctx\.refine\)/);
  assert.doesNotMatch(dev, /t\.recent === 'added' && !started/, 'the old "new and not refined" rule is gone');
});
