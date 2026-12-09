//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JiraApiError } from '../jira/errors.js';
import type { JiraField, JiraPort } from '../jira/types.js';
import { fromConfirm, type Approved } from './approvals.js';
import { PortViewerJira, type CriteriaPlacement } from './jira.js';

type Created = { description: string; fields?: Record<string, string>; jsonFields?: Record<string, unknown[]> };

function rig(o: { fields?: JiraField[]; reject?: (n: number, input: Created) => Error | undefined; setting?: string } = {}) {
  const created: Created[] = [];
  const port = {
    fields: async () => o.fields ?? [],
    create: async (input: Created) => {
      created.push({ description: input.description, ...(input.fields ? { fields: input.fields } : {}), ...(input.jsonFields ? { jsonFields: input.jsonFields } : {}) });
      const err = o.reject?.(created.length, input);
      if (err) throw err;
      return { key: 'ABC-900', id: '900' };
    },
  } as unknown as JiraPort;
  return { jira: new PortViewerJira(port, () => o.setting), created };
}

async function approved(): Promise<Approved> {
  const a = await fromConfirm({ confirm: async () => true }).request({ kind: 'po-handoff-create', title: 't', detail: 'd', approveLabel: 'ok' });
  assert.ok(a);
  return a;
}

const AC: JiraField = { id: 'customfield_10100', name: 'Acceptance Criteria', custom: true, type: 'string' };
const INPUT = { projectKey: 'ABC', summary: 'Debug menu', description: 'As a tester, I want a debug menu.\n', criteria: ['Scenarios are listed', 'A scenario can be turned off'] };

async function create(r: ReturnType<typeof rig>): Promise<{ key: string | undefined; placed: CriteriaPlacement | undefined }> {
  const placed: { at?: CriteriaPlacement } = {};
  const key = await r.jira.create(await approved(), { ...INPUT, onPlaced: (w) => (placed.at = w) }, 'run-1');
  return { key, placed: placed.at };
}

test('a text Acceptance Criteria field takes the criteria; the description no longer repeats them', async () => {
  const r = rig({ fields: [{ id: 'customfield_1', name: 'Team', custom: true, type: 'string' }, AC] });
  const out = await create(r);
  assert.equal(out.key, 'ABC-900');
  assert.deepEqual(out.placed, { in: 'field', field: 'Acceptance Criteria' });
  assert.equal(r.created.length, 1);
  assert.deepEqual(r.created[0]!.fields, { customfield_10100: '- Scenarios are listed\n- A scenario can be turned off' });
  assert.doesNotMatch(r.created[0]!.description, /Acceptance Criteria/);
});

test('no such field, or only a retired one ("(old)"): the criteria are the description\'s section, as before', async () => {
  for (const fields of [[], [{ ...AC, name: 'Acceptance Criteria (old)' }]]) {
    const r = rig({ fields });
    const out = await create(r);
    assert.equal(out.placed?.in, 'description');
    assert.equal(r.created.length, 1);
    assert.equal(r.created[0]!.fields, undefined);
    assert.match(r.created[0]!.description, /## Acceptance Criteria\n- Scenarios are listed\n- A scenario can be turned off\n$/);
  }
});

test('A checklist plugin\'s field (Okapya) takes the criteria as items, ahead of a text field', async () => {
  const r = rig({ fields: [AC, { id: 'customfield_11100', name: 'Acceptance Criteria Checklist', custom: true, type: 'array', plugin: 'com.okapya.jira.checklist:checklist' }] });
  const out = await create(r);
  assert.deepEqual(out.placed, { in: 'field', field: 'Acceptance Criteria Checklist', checklist: true });
  assert.equal(r.created[0]!.fields, undefined);
  assert.equal(r.created[0]!.jsonFields?.customfield_11100?.length, 2);
  assert.doesNotMatch(r.created[0]!.description, /Acceptance Criteria/);
});

test('Jira will not set the field on a new Story (not on its create screen): the same ticket again, the criteria in the description', async () => {
  const r = rig({ fields: [AC], reject: (n) => (n === 1 ? new JiraApiError(400, { errors: { customfield_10100: "Field 'customfield_10100' cannot be set. It is not on the appropriate screen, or unknown." } }, 'create') : undefined) });
  const out = await create(r);
  assert.equal(out.key, 'ABC-900');
  assert.equal(r.created.length, 2);
  assert.equal(r.created[1]!.fields, undefined);
  assert.match(r.created[1]!.description, /## Acceptance Criteria/);
  assert.equal(out.placed?.in, 'description');
  assert.match(out.placed?.in === 'description' ? out.placed.why : '', /would not set Acceptance Criteria/);
});

test('any other failure is not retried (it may be about something else, and a write is never repeated blindly)', async () => {
  const r = rig({ fields: [AC], reject: () => new JiraApiError(400, { errors: { customfield_10300: 'Team is required.' } }, 'create') });
  await assert.rejects(create(r), /Team is required/);
  assert.equal(r.created.length, 1);
});

test('a configured field id is used even when the field list does not show it; no criteria: a plain create', async () => {
  const r = rig({ setting: 'customfield_20200' });
  const out = await create(r);
  assert.deepEqual(out.placed, { in: 'field', field: 'customfield_20200' });
  assert.ok(r.created[0]!.fields?.customfield_20200);
  const plain = rig({ fields: [AC] });
  await plain.jira.create(await approved(), { projectKey: 'ABC', summary: 's', description: 'd' }, 'run-1');
  assert.deepEqual(plain.created, [{ description: 'd' }]);
});
