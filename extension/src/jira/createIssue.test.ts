// The ONE create path (jira/createIssue.ts) writes the criteria to the site's Okapya checklist (never to "Acceptance Criteria (old)"), falls back on a
// refusal, and gives the ticket its project's Plans team (left out, and said, when the create screen refuses it).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createIssue, type TeamSource } from './createIssue.js';
import { JiraApiError } from './errors.js';
import type { JiraCreateInput, JiraField } from './types.js';
import { AcceptanceFieldResolver } from '../live/acceptanceField.js';

const OLD: JiraField = { id: 'customfield_10502', name: 'Acceptance Criteria (old)', custom: true, type: 'string' };
const CHECKLIST: JiraField = { id: 'customfield_10501', name: 'Acceptance Criteria Checklist', custom: true, type: 'array', plugin: 'com.okapya.jira.checklist:checklist' };
const PROXY: JiraField = { id: 'customfield_12000', name: 'Acceptance Criteria Checklist (board only)', custom: true, type: 'string', plugin: 'com.okapya.jira.checklist:checklistReadOnly' };
const TEXT: JiraField = { id: 'customfield_10100', name: 'Acceptance Criteria', custom: true, type: 'string' };

const refuse = (id: string): JiraApiError => new JiraApiError(400, { errors: { [id]: `Field '${id}' cannot be set. It is not on the appropriate screen, or unknown.` } }, 'create');

function rig(fields: JiraField[], reject: (n: number, input: JiraCreateInput) => Error | undefined = () => undefined) {
  const created: JiraCreateInput[] = [];
  const jira = {
    fields: async () => fields,
    create: async (input: JiraCreateInput) => {
      created.push(input);
      const err = reject(created.length, input);
      if (err) throw err;
      return { key: 'ACME-3000', id: '3000' };
    },
  };
  return { deps: { jira, acceptance: new AcceptanceFieldResolver(jira, () => undefined), team: null }, created };
}

const INPUT = { projectKey: 'ACME', summary: 'A new bike-service service', description: 'As a rider ...\n', criteria: ['It runs on its own', 'It is monitored'] };

test('the criteria go to the Okapya checklist as items (JSON, no wiki), never to "Acceptance Criteria (old)"; the description has no section', async () => {
  const { deps, created } = rig([OLD, PROXY, CHECKLIST]);
  const made = await createIssue(deps, INPUT, 'run-1');
  assert.deepEqual(made.criteria, { in: 'field', field: 'Acceptance Criteria Checklist', checklist: true });
  assert.equal(created.length, 1);
  assert.deepEqual(created[0]!.jsonFields, {
    customfield_10501: [
      { name: 'It runs on its own', checked: false, mandatory: true, rank: 0 },
      { name: 'It is monitored', checked: false, mandatory: true, rank: 1 },
    ],
  });
  assert.equal(created[0]!.fields, undefined, 'nothing goes to the (old) text field');
  assert.doesNotMatch(created[0]!.description, /Acceptance Criteria/);
});

test('the create screen refuses the checklist: the text field next; that refused too, the description', async () => {
  const one = rig([CHECKLIST, TEXT], (n) => (n === 1 ? refuse('customfield_10501') : undefined));
  const a = await createIssue(one.deps, INPUT, 'run-1');
  assert.equal(one.created.length, 2);
  assert.equal(one.created[1]!.jsonFields, undefined);
  assert.deepEqual(one.created[1]!.fields, { customfield_10100: '- It runs on its own\n- It is monitored' });
  assert.deepEqual(a.criteria, { in: 'field', field: 'Acceptance Criteria' });
  const two = rig([CHECKLIST, TEXT], (n) => (n === 1 ? refuse('customfield_10501') : n === 2 ? refuse('customfield_10100') : undefined));
  const b = await createIssue(two.deps, INPUT, 'run-1');
  assert.equal(two.created.length, 3);
  assert.match(two.created[2]!.description, /## Acceptance Criteria\n- It runs on its own\n- It is monitored\n$/);
  assert.equal(b.criteria?.in, 'description');
});

test('only a retired text field ("(old)"): the criteria go in the description, the old field is left alone', async () => {
  const { deps, created } = rig([OLD]);
  const made = await createIssue(deps, INPUT, 'run-1');
  assert.equal(made.criteria?.in, 'description');
  assert.equal(created[0]!.fields, undefined);
  assert.match(created[0]!.description, /## Acceptance Criteria/);
});

function teams(over: Partial<TeamSource> = {}): TeamSource & { learned: string[] } {
  const learned: string[] = [];
  return {
    learned,
    field: async () => ({ id: 'customfield_10503', name: 'Team' }),
    forProject: async () => ({ id: '501', name: 'Falcon Team', source: 'derived', from: 'ACME-2084' }),
    named: async (n) => (/falcon|501/i.test(n) ? { id: '501', name: 'Falcon Team' } : undefined),
    learn: async (p, t, from) => void learned.push(`${p}:${t.id}:${from}`),
    ...over,
  };
}

test('the project\'s team goes with the create as the id string Advanced Roadmaps takes; a team the caller names is learned for the project', async () => {
  const { deps, created } = rig([]);
  const made = await createIssue({ ...deps, team: teams() }, { projectKey: 'ACME', summary: 's', description: 'd' }, 'run-1');
  assert.deepEqual(created[0]!.jsonFields, { customfield_10503: '501' });
  assert.deepEqual(made.team, { id: '501', name: 'Falcon Team', source: 'derived', from: 'ACME-2084' });
  const src = teams();
  const named = rig([]);
  await createIssue({ ...named.deps, team: src }, { projectKey: 'ACME', summary: 's', description: 'd', team: 'Falcon Team' }, 'run-1');
  assert.deepEqual(named.created[0]!.jsonFields, { customfield_10503: '501' });
  assert.deepEqual(src.learned, ['ACME:501:ACME-3000']);
  const none = rig([]);
  await createIssue({ ...none.deps, team: teams() }, { projectKey: 'ACME', summary: 's', description: 'd', team: null }, 'run-1');
  assert.equal(none.created[0]!.jsonFields, undefined, 'null: the caller said no team');
});

test('the create screen refuses the Team field: the ticket is created without it, and "the team" is said; a lookup that fails never blocks', async () => {
  const { deps, created } = rig([CHECKLIST], (n) => (n === 1 ? refuse('customfield_10503') : undefined));
  const made = await createIssue({ ...deps, team: teams() }, INPUT, 'run-1');
  assert.equal(created.length, 2);
  assert.deepEqual(Object.keys(created[1]!.jsonFields ?? {}), ['customfield_10501'], 'the checklist stays, the team is left out');
  assert.deepEqual(made.leftOut, ['the team']);
  assert.equal(made.team, undefined);
  const broken = rig([]);
  const ok = await createIssue({ ...broken.deps, team: teams({ forProject: async () => { throw new Error('HTTP 500'); } }) }, { projectKey: 'ACME', summary: 's', description: 'd' }, 'run-1');
  assert.equal(ok.key, 'ACME-3000');
  assert.equal(broken.created[0]!.jsonFields, undefined);
  assert.deepEqual(ok.leftOut, ['the team (HTTP 500)'], 'the ticket is made; that its team could not be looked up is said');
});

test('the field list, the team lookup and the create all run for the project\'s own Jira instance (forTicket)', async () => {
  const { ticketInScope } = await import('../projects/projects.js');
  const seen: (string | undefined)[] = [];
  const jira = {
    fields: async () => (seen.push(ticketInScope()), [CHECKLIST]),
    create: async () => (seen.push(ticketInScope()), { key: 'CC-1', id: '1' }),
  };
  await createIssue({ jira, acceptance: new AcceptanceFieldResolver(jira, () => undefined), team: teams({ forProject: async () => (seen.push(ticketInScope()), undefined) }) }, { ...INPUT, projectKey: 'cc' }, 'run-1');
  assert.ok(seen.length >= 3);
  assert.ok(seen.every((k) => k === 'CC'), String(seen));
});
