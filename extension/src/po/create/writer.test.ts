// The ONE writer's Create. Over the in-memory Jira (jira/fakeJira.ts) and over the real client on a fake transport (the wire: the marker, the request
// body). Create = one write; the criteria go to Jira's Acceptance Criteria field, or into the description when the create screen refuses that field; the
// logged approval; the re-check at write time (Dev mode, kill switch); an interrupted Create is adopted, not repeated; a new component Jira refuses is said in words.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JiraApiError, JiraForbiddenError } from '../../jira/errors.js';
import { FakeJira, restIssue } from '../../jira/fakeJira.js';
import type { JiraCreateInput } from '../../jira/types.js';
import type { ExecMode } from '../../wizard/types.js';
import type { WriteLogEntry } from '../actions/approvalLog.js';
import { JiraPoWriter } from '../actions/jiraWriter.js';
import { consentFor } from '../actions/registry.js';
import type { PoWriteOp } from '../actions/types.js';

const consent = consentFor('panel-click', 'Create "Keep a guest basket" (Ticket #8) in SHOP in Jira');
const FIELDS = [
  { id: 'customfield_10200', name: 'Acceptance Criteria', custom: true, type: 'string' },
  { id: 'customfield_10014', name: 'Epic Link', custom: true, type: 'any' },
  { id: 'customfield_10011', name: 'Epic Name', custom: true, type: 'string' },
];
const OP: Extract<PoWriteOp, { kind: 'createTicket' }> = {
  kind: 'createTicket',
  key: 'Ticket #8',
  project: 'SHOP',
  summary: 'Keep a guest basket for 7 days',
  description: 'Guests keep their basket.\n\n## Why\nOrders are lost.\n',
  issueType: 'Story',
  criteria: ['Given a guest, then the basket stays.', 'Given day 8, then it is empty.'],
  priority: 'High',
  epic: 'SHOP-9',
  labels: ['basket', 'backlog-ready'],
  components: ['Basket'],
};

function rig(over: { mode?: ExecMode; stopped?: boolean; fieldRefusals?: string[]; createdKeys?: string[]; found?: string } = {}) {
  const jira = new FakeJira({ fields: FIELDS, createdKeys: over.createdKeys ?? ['SHOP-9001', 'SHOP-9001'], search: () => (over.found ? [restIssue(over.found, { summary: OP.summary })] : []) });
  const refusals = [...(over.fieldRefusals ?? [])];
  const realCreate = jira.create.bind(jira);
  jira.create = async (input: JiraCreateInput, write) => {
    const field = refusals.shift();
    if (field) {
      await realCreate(input, write).catch(() => undefined); // recorded as an attempt
      throw new JiraApiError(400, { errors: { [field]: `Field '${field}' cannot be set. It is not on the appropriate screen, or unknown.` } }, 'on create');
    }
    return realCreate(input, write);
  };
  const log: WriteLogEntry[] = [];
  const state = { mode: over.mode ?? 'po', stopped: over.stopped ?? false };
  const writer = new JiraPoWriter({ jira, runId: () => 'po-act-test', gate: { mode: async () => state.mode, stopped: async () => state.stopped }, log: { record: async (e) => void log.push(e) } });
  return { jira, writer, log, state };
}

test('Create is ONE write: summary, description, priority, labels, components, the epic link and the criteria in Jira\'s Acceptance Criteria field, with the run id', async () => {
  const { jira, writer } = rig();
  const out = await writer.apply(OP, consent);
  assert.deepEqual(out.kind === 'written' && out.createdKey, 'SHOP-9001');
  const creates = jira.of('create');
  assert.equal(creates.length, 1);
  assert.equal(jira.writes().length, 1, 'no second write (no label call, no epic call, no transition)');
  const a = creates[0]!.args as unknown as JiraCreateInput & { runId: string };
  assert.deepEqual([a.projectKey, a.summary, a.issueType, a.runId], ['SHOP', 'Keep a guest basket for 7 days', 'Story', 'po-act-test']);
  assert.deepEqual(a.meta, { priority: 'High', labels: ['basket', 'backlog-ready'], components: ['Basket'] });
  assert.equal(a.rawFields!.customfield_10014, 'SHOP-9', 'the epic link');
  assert.equal(a.fields!.customfield_10200, '- Given a guest, then the basket stays.\n- Given day 8, then it is empty.', 'the criteria in the field');
  assert.doesNotMatch(a.description, /Acceptance Criteria/);
});

test('the create screen refuses the Acceptance Criteria field (a 400 writes nothing): the same ticket is made again with the criteria in the description', async () => {
  const { jira, writer } = rig({ fieldRefusals: ['customfield_10200'] });
  const out = await writer.apply(OP, consent);
  assert.ok(out.kind === 'written' && out.createdKey === 'SHOP-9001');
  const attempts = jira.of('create');
  assert.equal(attempts.length, 2, 'the refused attempt (wrote nothing) and the one that created');
  const last = attempts[1]!.args as unknown as JiraCreateInput;
  assert.match(last.description, /## Acceptance Criteria\n- Given a guest, then the basket stays\.\n- Given day 8, then it is empty\./);
  assert.equal(last.fields?.customfield_10200, undefined);
});

test('a create screen that does not take Priority: the ticket is made without it and the writer SAYS so', async () => {
  const { writer } = rig({ fieldRefusals: ['priority'] });
  const out = await writer.apply(OP, consent);
  assert.ok(out.kind === 'written' && out.createdKey === 'SHOP-9001' && out.leftOut?.includes('priority'), JSON.stringify(out));
});

test('an Epic Link that is not on this Jira: created without the epic, and said', async () => {
  const jira = new FakeJira({ fields: [FIELDS[0]!], createdKeys: ['SHOP-9002'] });
  const out = await new JiraPoWriter({ jira }).apply(OP, consent);
  assert.ok(out.kind === 'written' && out.leftOut?.some((x) => /Epic Link/.test(x)));
  assert.equal((jira.of('create')[0]!.args as unknown as JiraCreateInput).rawFields?.customfield_10014, undefined);
});

test('the approval is LOGGED before the write (a hash of the text, never the text) and the outcome after', async () => {
  const { writer, log } = rig();
  await writer.apply(OP, consent);
  assert.deepEqual(log.map((e) => e.event), ['approved', 'written']);
  assert.equal(log[0]!.via, 'panel-click');
  assert.ok(log[0]!.textHash && !JSON.stringify(log).includes('Keep a guest basket'), 'a hash, never the words');
  assert.equal(log[1]!.detail, 'SHOP-9001');
});

test('HARDLINE 4 and the kill switch, re-checked AT WRITE TIME: the registry looked earlier; a switch to Dev or Stop in between refuses the write', async () => {
  const dev = rig({ mode: 'dev' });
  const a = await dev.writer.apply(OP, consent);
  assert.ok(a.kind === 'refused' && /Dev mode/.test(a.reason));
  assert.equal(dev.jira.writes().length, 0);
  const stopped = rig({ stopped: true });
  const b = await stopped.writer.apply(OP, consent);
  assert.ok(b.kind === 'refused' && /kill switch/.test(b.reason));
  assert.equal(stopped.jira.writes().length, 0);
  assert.deepEqual(dev.log.map((e) => e.event), ['refused'], 'a refused write is logged too, and never as approved');
  // the other way: PO mode, kill switch off: written
  const ok = rig();
  assert.equal((await ok.writer.apply(OP, consent)).kind, 'written');
});

test('no consent text: nothing is written and nothing is logged as approved', async () => {
  const { jira, writer, log } = rig();
  const out = await writer.apply(OP, { via: 'panel-click', text: '  ' });
  assert.equal(out.kind, 'refused');
  assert.equal(jira.writes().length, 0);
  assert.equal(log.length, 0);
});

test('a Create cut off by a reload (resumed): the ticket is looked for first and adopted, so nothing is written twice; not found: it is created', async () => {
  const found = rig({ found: 'SHOP-77' });
  const a = await found.writer.apply({ ...OP, resumed: true }, consent);
  assert.ok(a.kind === 'written' && a.adopted === true && a.createdKey === 'SHOP-77');
  assert.equal(found.jira.of('create').length, 0, 'no second ticket');
  assert.equal(found.log.at(-1)!.event, 'adopted');
  const none = rig();
  const b = await none.writer.apply({ ...OP, resumed: true }, consent);
  assert.ok(b.kind === 'written' && !b.adopted && b.createdKey === 'SHOP-9001');
  // not resumed: never looks
  const plain = rig({ found: 'SHOP-77' });
  assert.equal(((await plain.writer.apply(OP, consent)) as { createdKey?: string }).createdKey, 'SHOP-9001');
});

test('a new component: written through the writer; Jira\'s refusal (no admin right) comes back in plain words and is not a crash', async () => {
  const jira = new FakeJira({});
  const writer = new JiraPoWriter({ jira });
  const ok = await writer.apply({ kind: 'createComponent', key: 'Ticket #8', project: 'SHOP', name: 'Fresh' }, consent);
  assert.ok(ok.kind === 'written' && /Fresh/.test(ok.summary));
  jira.createComponent = async () => {
    throw new JiraForbiddenError('jira.example.test', 'component');
  };
  const refused = await writer.apply({ kind: 'createComponent', key: 'Ticket #8', project: 'SHOP', name: 'Fresh2' }, consent);
  assert.ok(refused.kind === 'refused' && /administrator right/.test(refused.reason) && /Fresh2/.test(refused.reason), JSON.stringify(refused));
});

test('a new epic is an Epic ticket made through the same create path, with the Epic Name field when the site has one', async () => {
  const jira = new FakeJira({ fields: FIELDS, createdKeys: ['SHOP-9100'] });
  const out = await new JiraPoWriter({ jira }).apply({ kind: 'createEpic', key: 'Ticket #8', project: 'SHOP', name: 'Returns' }, consent);
  assert.ok(out.kind === 'written' && out.createdKey === 'SHOP-9100');
  const a = jira.of('create')[0]!.args as unknown as JiraCreateInput;
  assert.deepEqual([a.issueType, a.summary, a.fields?.customfield_10011], ['Epic', 'Returns', 'Returns']);
});

// ---- the wire: the real Jira client under the writer -------------------------------------------------------------------------------

import { CredentialChain } from '../../github/credentials.js';
import { HttpClient, type HttpRequest, type HttpResponse, type HttpTransport } from '../../github/http.js';
import { JiraClient } from '../../jira/client.js';

const jsonRes = (status: number, body: unknown): HttpResponse => ({ status, text: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

test('on the wire: ONE POST to /issue with the marker on the description, the system fields, the criteria field and the epic link; nothing else is written', async () => {
  const sent: HttpRequest[] = [];
  const transport: HttpTransport = {
    async send(req) {
      sent.push(req);
      if (req.method === 'GET' && /\/field$/.test(req.url)) return jsonRes(200, FIELDS.map((f) => ({ id: f.id, name: f.name, custom: true, schema: { type: f.type } })));
      if (req.method === 'POST' && /\/issue$/.test(req.url)) return jsonRes(201, { id: '10', key: 'SHOP-31' });
      return jsonRes(200, {});
    },
  };
  const jira = new JiraClient({ http: new HttpClient({ transport, sleep: async () => undefined }), credentials: new CredentialChain([{ name: 'env', get: async () => 'pat' }]), baseUrl: () => 'https://jira.example.test' });
  const out = await new JiraPoWriter({ jira, runId: () => 'po-act-wire' }).apply(OP, consent);
  assert.ok(out.kind === 'written' && out.createdKey === 'SHOP-31');
  const writes = sent.filter((r) => r.method !== 'GET');
  assert.equal(writes.length, 1, 'exactly one write');
  assert.equal(writes[0]!.method, 'POST');
  assert.match(writes[0]!.url, /\/rest\/api\/2\/issue$/);
  const b = JSON.parse(writes[0]!.body!) as { fields: Record<string, any> };
  assert.match(b.fields.description, /Written by J\.O\.B\.S — run po-act-wire/, 'the provenance marker');
  assert.deepEqual([b.fields.project, b.fields.priority, b.fields.labels, b.fields.components], [{ key: 'SHOP' }, { name: 'High' }, ['basket', 'backlog-ready'], [{ name: 'Basket' }]]);
  assert.equal(b.fields.customfield_10014, 'SHOP-9');
  assert.match(b.fields.customfield_10200, /Given a guest, then the basket stays/);
  assert.equal(b.fields.sprint, undefined, 'always to the backlog: no sprint is named');
});
