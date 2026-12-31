// The ITSM tools. The rules under test: the read is for every role; every write is a live action (2.4.3, any agent in Dev mode; PO
// mode only reads): the live check (the Planner in development, else the person) decides, approve writes, refuse does not, ask-human raises a Needs
// you gate showing the exact text and writes only once the person approved that exact write; the kill switch
// refuses the writes; spend or budget is refused; the context comes by code. The J.O.B.S ITSM agent is retired: the chat opens in J.O.B.S Dev.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ItsmHost } from '../itsm/host.js';
import { ItsmActivity, memoryActivityStore } from '../itsm/activity.js';
import { ItsmLinks, memoryLinkStore } from '../itsm/links.js';
import { readItsm } from '../itsm/read.js';
import { makeSnow, sid } from '../itsm/testKit.js';
import type { FakeRow } from '../servicenow/fakeSnow.js';
import { invokeGuarded, type LmToolDeps } from './core.js';
import { ITSM_TOOLS, ITSM_WRITE_TOOLS, itsmChatOf, type ItsmToolPorts } from './itsmTools.js';
import { liveDecision, withLiveDecision } from './liveGate.js';
import type { LiveCheckInput, LiveCheckResult } from '../devagent/liveCheck.js';
import { GateRegistry } from '../devagent/pipeline/gates.js';
import { configureHardlines, resetHardlines } from '../hardlines/check.js';

const root = join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { contributes: { chatAgents: { path: string }[]; languageModelTools: { name: string; toolReferenceName: string; modelDescription: string; inputSchema: { required: string[]; properties: Record<string, unknown> } }[] } };
const def = (name: string) => ITSM_TOOLS.find((t) => t.name === name)!;

const ITSM_REFS = ['jobsItsmRead', 'jobsItsmTriageResult', 'jobsItsmComment', 'jobsItsmWorkNote', 'jobsItsmAssign', 'jobsItsmSetState', 'jobsItsmResolve', 'jobsItsmCreate'];
const READ_ONLY_CONTEXT = ['jobsDocsSearch', 'jobsArchiveSearch'];

// ---- the manifest ------------------------------------------------------------------------------------------------------------

test('the ITSM agent is retired: no agent file, no chatAgents entry; the tools stay', () => {
  assert.ok(!pkg.contributes.chatAgents.some((a) => a.path === './agents/jobs-itsm.agent.md'));
  assert.ok(ITSM_REFS.every((r) => pkg.contributes.languageModelTools.some((t) => t.toolReferenceName === r)));
});

test('the eight tools are declared, named like their definitions, and every one but create takes the record number', () => {
  const declared = new Map(pkg.contributes.languageModelTools.map((t) => [t.name, t]));
  assert.deepEqual(ITSM_TOOLS.map((t) => t.name).sort(), ['jobs_itsmAssign', 'jobs_itsmComment', 'jobs_itsmCreate', 'jobs_itsmRead', 'jobs_itsmResolve', 'jobs_itsmSetState', 'jobs_itsmTriageResult', 'jobs_itsmWorkNote']);
  assert.deepEqual(declared.get('jobs_itsmCreate')!.inputSchema.required, ['shortDescription', 'why']);
  assert.match(declared.get('jobs_itsmCreate')!.modelDescription, /Only when the person asked for a new ticket[\s\S]*ALWAYS the person's decision[\s\S]*jobsAnswerGate/);
  for (const d of ITSM_TOOLS.filter((t) => t.name !== 'jobs_itsmCreate')) {
    const t = declared.get(d.name);
    assert.ok(t, `${d.name} is declared in package.json`);
    assert.ok('number' in t.inputSchema.properties && t.inputSchema.required.includes('number'), d.name);
  }
  assert.deepEqual(declared.get('jobs_itsmResolve')!.inputSchema.required, ['number', 'code', 'notes']);
  assert.match(declared.get('jobs_itsmResolve')!.modelDescription, /Only when the person asked to resolve/);
  for (const name of ITSM_WRITE_TOOLS.filter((n) => n !== 'jobs_itsmCreate')) {
    assert.match(declared.get(name)!.modelDescription, /Any agent may call it in Dev mode \(PO mode only reads ITSM\)[\s\S]*live consequences[\s\S]*the Planner checks the exact write[\s\S]*outside development, or with no approved plan, the person decides[\s\S]*jobsAnswerGate/, name);
    assert.ok('why' in declared.get(name)!.inputSchema.properties, name);
  }
  assert.doesNotMatch(declared.get('jobs_itsmRead')!.modelDescription, /Dev only/);
});

test('the chat title a tool call is filed under is "ITSM - <number>"', () => {
  assert.equal(itsmChatOf({ number: 'inc0012345' }), 'ITSM - INC0012345');
  assert.equal(itsmChatOf({ number: 'nonsense' }), undefined);
});

// ---- the live gate and what the person is shown --------------------------------------------------------------------------------------

const card = (name: string, input: Record<string, unknown>) => def(name).live!.card(input, deps({}), 'Planner: ask-human. No approved plan.');

test('every write tool is a live action (Dev mode) whose ask-human shows the exact text; the read and the triage result are neither', async () => {
  for (const name of ['jobs_itsmRead', 'jobs_itsmTriageResult']) {
    assert.equal(def(name).live, undefined, name);
    assert.equal(def(name).mode, 'any', name);
  }
  for (const name of ITSM_WRITE_TOOLS) {
    assert.ok(def(name).live, `${name} is not live-gated: it would write without a check`);
    assert.equal(def(name).live!.system, 'itsm');
    assert.equal(def(name).mode, 'dev', name);
    assert.equal(def(name).confirmation, undefined, `${name}: never a fixed card: the live check decides`);
  }
  assert.equal(ITSM_WRITE_TOOLS.length, 6);
  const c = await card('jobs_itsmComment', { number: 'INC0012345', text: 'Please retry with another card.' });
  assert.match(c.title, /Post this comment on INC0012345\?/);
  assert.match(c.message, /Please retry with another card\./);
  assert.match(c.message, /Checked before it is written:\nPlanner: ask-human\. No approved plan\./);
  const r = await card('jobs_itsmResolve', { number: 'INC0012345', code: 'Solved (Permanently)', notes: 'Timeout raised to 60 s.' });
  assert.match(r.message, /RESOLVED/);
  assert.match(r.message, /Solved \(Permanently\)/);
  assert.match(r.message, /Timeout raised to 60 s\./);
});

test('the card warns before it asks when the text carries spend or budget', async () => {
  assert.match((await card('jobs_itsmWorkNote', { number: 'INC0012345', text: 'Estimate $6.40 · 16% of the $41.20 left' })).message, /will REFUSE this write/);
  assert.doesNotMatch((await card('jobs_itsmWorkNote', { number: 'INC0012345', text: 'Checked the gateway.' })).message, /REFUSE/);
});

// ---- running the tools -----------------------------------------------------------------------------------------------------------

const check = (verdict: LiveCheckResult['verdict'], reason: string): LiveCheckResult => ({ verdict, reason, planner: { verdict, reason, model: 'claude-opus-5.5' }, development: true });
const APPROVE = check('approve', 'Planner (claude-opus-5.5): approve. The plan tells the caller what was fixed.');

function deps(o: { stopped?: boolean; ports?: ItsmToolPorts | undefined; verdict?: LiveCheckResult; asked?: LiveCheckInput[]; mode?: string; linked?: string; gates?: GateRegistry }): LmToolDeps {
  return {
    sidecar: { async request<T>(method: string): Promise<T> { return (method === 'control/status' ? { stopped: o.stopped ?? false } : { mode: o.mode ?? 'dev' }) as T; } },
    degraded: () => undefined,
    storagePath: '/s',
    workspaceRoot: () => '/w',
    reviewDraft: async () => ({ kind: 'error', message: 'x' }),
    inboxRefresh: async () => { throw new Error('no'); },
    itsm: () => o.ports,
    liveCheck: async (i) => (o.asked?.push(i), o.verdict ?? APPROVE),
    gates: o.gates ?? new GateRegistry(),
    itsmJiraOf: () => o.linked,
    handoffInfo: (id) => (id === 'h-rev' ? { role: 'reviewer', ticket: 'ABC-1' } : id === 'h-dev' ? { role: 'dev-writer', ticket: 'ABC-1' } : undefined),
    trace: () => undefined,
  };
}

function fakePorts() {
  const calls: { kind: string; number: string; input: unknown }[] = [];
  const ports: ItsmToolPorts = {
    read: async (n) => `context of ${n}`,
    write: async (kind, number, input) => (calls.push({ kind, number, input }), { ok: true, message: `${number}: ${kind} written and verified.` }),
    triageResult: (number, result) => (calls.push({ kind: 'triage', number, input: result }), { ok: true, message: `${number} now waits for routing.` }),
  };
  return { ports, calls };
}

test('the read tool returns the context by code; a missing or odd number is refused with what is needed', async () => {
  const f = fakePorts();
  assert.equal(await invokeGuarded(def('jobs_itsmRead'), { number: 'INC0012345' }, deps({ ports: f.ports })), 'context of INC0012345');
  assert.match(await invokeGuarded(def('jobs_itsmRead'), {}, deps({ ports: f.ports })), /Needs number/);
  assert.match(await invokeGuarded(def('jobs_itsmRead'), { number: 'drop table' }, deps({ ports: f.ports })), /Needs number/);
});

test('a write tool passes exactly what it was given to the consent-gated path; missing pieces write nothing', async () => {
  const f = fakePorts();
  const d = deps({ ports: f.ports });
  await invokeGuarded(def('jobs_itsmComment'), { number: 'INC0012345', text: 'hello' }, d);
  await invokeGuarded(def('jobs_itsmSetState'), { number: 'INC0012345', state: 'On Hold', note: 'waiting for the vendor' }, d);
  await invokeGuarded(def('jobs_itsmResolve'), { number: 'INC0012345', code: 'Solved (Permanently)', notes: 'done' }, d);
  await invokeGuarded(def('jobs_itsmAssign'), { number: 'INC0012345' }, d);
  assert.deepEqual(f.calls, [
    { kind: 'comment', number: 'INC0012345', input: { text: 'hello' } },
    { kind: 'set-state', number: 'INC0012345', input: { choice: 'On Hold', text: 'waiting for the vendor' } },
    { kind: 'resolve', number: 'INC0012345', input: { choice: 'Solved (Permanently)', text: 'done' } },
    { kind: 'assign', number: 'INC0012345', input: {} },
  ]);
  const before = f.calls.length;
  assert.match(await invokeGuarded(def('jobs_itsmComment'), { number: 'INC0012345' }, d), /Needs text/);
  assert.match(await invokeGuarded(def('jobs_itsmResolve'), { number: 'INC0012345', code: 'Solved (Permanently)' }, d), /Needs code/);
  assert.match(await invokeGuarded(def('jobs_itsmSetState'), { number: 'INC0012345' }, d), /Needs state/);
  assert.equal(f.calls.length, before, 'nothing reached the write path');
});

test('the kill switch refuses every ITSM tool before anything else runs, writes included; reading a ticket still works', async () => {
  const f = fakePorts();
  for (const t of ITSM_TOOLS.filter((x) => x.name !== 'jobs_itsmRead')) assert.match(await invokeGuarded(t, { number: 'INC0012345', text: 'x', state: 's', code: 'c', notes: 'n' }, deps({ stopped: true, ports: f.ports })), /kill switch/, t.name);
  assert.deepEqual(f.calls, []);
});

test('with ServiceNow not connected in this window, nothing is read or written and the answer says so', async () => {
  for (const t of ITSM_TOOLS) assert.match(await invokeGuarded(t, { number: 'INC0012345', text: 'x', state: 's', code: 'c', notes: 'n', verdict: 'defect', reason: 'r', shortDescription: 'x', why: 'w' }, deps({ ports: undefined })), /not connected/, t.name);
});

test('the live gate: approve writes, refuse writes nothing, ask-human raises a Needs you gate and writes only once the person approved it', async () => {
  const asked: LiveCheckInput[] = [];
  const f = fakePorts();
  const input = { number: 'INC0012345', text: 'Fixed in release 4.2.', why: 'The plan closes the loop with the caller.' };
  assert.match(await invokeGuarded(def('jobs_itsmComment'), input, deps({ ports: f.ports, asked, linked: 'ABC-1' })), /written and verified/);
  assert.deepEqual(asked[0], { system: 'itsm', key: 'ABC-1', handoff: undefined, action: 'comment on INC0012345, text: Fixed in release 4.2.', why: 'The plan closes the loop with the caller.' });
  assert.equal(f.calls.length, 1);
  const refused = await invokeGuarded(def('jobs_itsmSetState'), { number: 'INC0012345', state: 'Resolved' }, deps({ ports: f.ports, verdict: check('refuse', 'Planner (claude-opus-5.5): refuse. The plan keeps it open until the release.') }));
  assert.match(refused, /Refused by the live check:\nPlanner \(claude-opus-5\.5\): refuse\. The plan keeps it open until the release\./);
  assert.equal(f.calls.length, 1, 'refused: nothing written');
  const gates = new GateRegistry();
  const ask = deps({ ports: f.ports, gates, verdict: check('ask-human', 'Planner: ask-human. No Jira ticket is named for this write.') });
  assert.match(await invokeGuarded(def('jobs_itsmAssign'), { number: 'INC0012345' }, ask), /the live check asks the person[\s\S]*option picker/);
  assert.equal(f.calls.length, 1, 'ask-human: nothing written');
  const [g] = gates.pending();
  assert.equal(g!.key, 'INC0012345', 'no linked ticket: the question is filed under the record');
  assert.match(g!.message, /assigned to you[\s\S]*No Jira ticket is named/);
  gates.answer(g!.runId, g!.gateId, { action: 'approve' });
  assert.match(await invokeGuarded(def('jobs_itsmAssign'), { number: 'INC0012345' }, ask), /written and verified/, "the person's approval");
  assert.equal(f.calls.length, 2);
});

test('PO mode only reads ITSM: the writes are refused before any check; any other agent (a Review handoff) may write, checked', async () => {
  const asked: LiveCheckInput[] = [];
  const f = fakePorts();
  assert.match(await invokeGuarded(def('jobs_itsmComment'), { number: 'INC0012345', text: 'x' }, deps({ ports: f.ports, asked, mode: 'po' })), /PO mode and this tool is Dev only/);
  assert.equal(await invokeGuarded(def('jobs_itsmRead'), { number: 'INC0012345' }, deps({ ports: f.ports, asked, mode: 'po' })), 'context of INC0012345');
  assert.equal(asked.length, 0);
  assert.deepEqual(f.calls, []);
  await invokeGuarded(def('jobs_itsmComment'), { number: 'INC0012345', text: 'x', handoff: 'h-dev' }, deps({ ports: f.ports, asked, linked: 'XYZ-9' }));
  assert.equal(asked[0]!.key, 'ABC-1', "a handoff's ticket is the contract");
  assert.equal(asked[0]!.handoff, 'h-dev');
  assert.match(await invokeGuarded(def('jobs_itsmComment'), { number: 'INC0012345', text: 'y', handoff: 'h-rev' }, deps({ ports: f.ports, asked })), /written and verified/, 'a Review agent may write too');
  assert.equal(asked[1]!.handoff, 'h-rev');
});

// ---- end to end over the real client and the in-memory ServiceNow ------------------------------------------------------------------

async function realHost() {
  const made = makeSnow();
  made.fake.tables.incident = made.fake.tables.task;
  (made.fake.tables.sys_choice ??= []).push(
    { sys_id: sid(210), name: 'incident', element: 'state', value: '3', label: 'On Hold', language: 'en', inactive: 'false' },
    { sys_id: sid(211), name: 'incident', element: 'close_code', value: 'Solved (Permanently)', label: 'Solved (Permanently)', language: 'en', inactive: 'false' },
  );
  const snap = await readItsm(made.snow, { now: () => Date.UTC(2026, 10, 16, 14, 30) });
  const links = new ItsmLinks(memoryLinkStore());
  const host = new ItsmHost({
    client: () => made.snow, snapshot: () => snap, links, activity: new ItsmActivity(memoryActivityStore()),
    openChat: async () => ({ ok: true }), focusChat: async () => false, openUrl: () => undefined, toast: () => undefined, say: () => undefined, refresh: () => undefined, changed: () => undefined, trace: () => undefined, now: () => Date.UTC(2026, 10, 16, 14, 30),
  });
  const ports: ItsmToolPorts = { read: (n) => host.readContext(n), write: (k, n, i) => host.writeConfirmed(k, n, i), triageResult: (n, r) => host.lifecycle.recordTriage(n, r), create: (q) => host.createRecord(q) };
  const row = (made.fake.tables.task as FakeRow[]).find((r) => r.number === 'INC0000001')!;
  return { ...made, ports, row, host, links };
}

test('end to end: read gives the context by code; a comment is written, verified and marked; a state is set by its label; resolve by code label', async () => {
  const r = await realHost();
  const d = deps({ ports: r.ports });
  const ctx = await invokeGuarded(def('jobs_itsmRead'), { number: 'INC0000001' }, d);
  assert.match(ctx, /ITSM ticket INC0000001/);
  assert.match(ctx, /SLA clocks:/);
  assert.match(ctx, /States the instance allows.*On Hold/);
  assert.deepEqual(r.fake.writes(), [], 'reading writes nothing');
  assert.match(await invokeGuarded(def('jobs_itsmComment'), { number: 'INC0000001', text: 'Please retry.' }, d), /written and verified/);
  assert.equal(r.fake.journal.at(-1)!.field, 'comments');
  assert.match(r.fake.journal.at(-1)!.text, /Written by J\.O\.B\.S — run /);
  assert.match(await invokeGuarded(def('jobs_itsmSetState'), { number: 'INC0000001', state: 'on hold' }, d), /written and verified/);
  assert.equal((r.row.state as { value: string }).value, '3');
  assert.match(await invokeGuarded(def('jobs_itsmResolve'), { number: 'INC0000001', code: 'solved (permanently)', notes: 'Raised the timeout.' }, d), /written and verified/);
  assert.equal((r.row.state as { value: string }).value, '6');
});

test('end to end: spend or budget in any tool text is refused and nothing is sent', async () => {
  const r = await realHost();
  const d = deps({ ports: r.ports });
  for (const [tool, input] of [
    ['jobs_itsmComment', { text: 'Remaining Budget: $41.20' }],
    ['jobs_itsmWorkNote', { text: 'This triage spent 12 credits' }],
    ['jobs_itsmSetState', { state: 'On Hold', note: 'Estimate $6.40 · 16% of the $41.20 left' }],
    ['jobs_itsmResolve', { code: 'Solved (Permanently)', notes: 'AI Credits used: 40' }],
  ] as const) {
    const out = await invokeGuarded(def(tool), { number: 'INC0000001', ...input }, d);
    assert.match(out, /Not written/, tool);
    assert.match(out, /never puts what it spends/, tool);
  }
  assert.deepEqual(r.fake.writes(), []);
});

test('end to end: a state the instance does not offer, and a ticket that does not exist, are refused without a write', async () => {
  const r = await realHost();
  const d = deps({ ports: r.ports });
  assert.match(await invokeGuarded(def('jobs_itsmSetState'), { number: 'INC0000001', state: 'Teleported' }, d), /Not written/);
  assert.match(await invokeGuarded(def('jobs_itsmComment'), { number: 'INC9999999', text: 'hello' }, d), /failed|No Record|not/i);
  assert.deepEqual(r.fake.writes(), []);
});

// ---- B4 M1: how Triage ends ----------------------------------------------------------------------------------------------------

test('B4: the triage-result tool records the verdict in J.O.B.S memory, has NO confirmation card (it writes nothing to a ticket system) and refuses a missing or odd verdict', async () => {
  const f = fakePorts();
  const d = deps({ ports: f.ports });
  assert.equal(def('jobs_itsmTriageResult').confirmation, undefined, 'it is not a ServiceNow or Jira write');
  assert.ok(!ITSM_WRITE_TOOLS.includes('jobs_itsmTriageResult'));
  assert.match(await invokeGuarded(def('jobs_itsmTriageResult'), { number: 'INC0012345', verdict: 'defect', reason: 'The payment call times out.', cause: 'The retry loop never ends.' }, d), /now waits for routing/);
  assert.deepEqual(f.calls, [{ kind: 'triage', number: 'INC0012345', input: { verdict: 'defect', reason: 'The payment call times out.', cause: 'The retry loop never ends.' } }]);
  assert.match(await invokeGuarded(def('jobs_itsmTriageResult'), { number: 'INC0012345', verdict: 'maybe', reason: 'x' }, d), /Needs verdict/);
  assert.match(await invokeGuarded(def('jobs_itsmTriageResult'), { number: 'INC0012345', verdict: 'defect' }, d), /Needs reason/);
  assert.match(await invokeGuarded(def('jobs_itsmTriageResult'), { verdict: 'defect', reason: 'x' }, d), /Needs number/);
  assert.equal(f.calls.length, 1, 'the refused calls recorded nothing');
});

// ---- creating a ticket ------------------------------------------------------------------------------------------------------

test('Create is always the person\'s, even when the check approves: the gate shows the exact fields, and it creates once they approved', async () => {
  const gates = new GateRegistry();
  const asked: LiveCheckInput[] = [];
  const made: unknown[] = [];
  const ports: ItsmToolPorts = { ...fakePorts().ports, create: async (q) => (made.push(q), { ok: true, number: 'INC0099999', url: 'https://snow.example.test/x', message: 'Created INC0099999 for Payments.' }) };
  const input = { shortDescription: 'Bike rental payments time out', description: 'Since 09:00, 30% of payments fail.', group: 'Payments', impact: '2', urgency: '1', ticket: 'ABC-7', why: 'The person asked to open an incident for the payments team.' };
  const d = deps({ ports, gates, asked });
  assert.match(await invokeGuarded(def('jobs_itsmCreate'), input, d), /asks the person[\s\S]*option picker/);
  assert.deepEqual(made, [], 'approved by the check, still not created');
  assert.equal(asked[0]!.key, 'ABC-7', 'its Jira ticket is the contract');
  assert.match(asked[0]!.action, /^create a ServiceNow ticket: Table: incident\nShort description: Bike rental payments time out\nAssignment group: Payments\nImpact: 2\nUrgency: 1\nLinked to: ABC-7/);
  const [g] = gates.pending();
  assert.match(g!.message, /Table: incident\nShort description: Bike rental payments time out[\s\S]*Description:\nSince 09:00/);
  assert.match(g!.message, /cannot be deleted from J\.O\.B\.S/);
  gates.answer(g!.runId, g!.gateId, { action: 'approve' });
  assert.match(await invokeGuarded(def('jobs_itsmCreate'), input, d), /Created INC0099999[\s\S]*ITSM - INC0099999/);
  assert.equal(made.length, 1);
  for (const [bad, why] of [[{ shortDescription: '' }, /short description/], [{ shortDescription: 'x', table: 'change_request' }, /incident, problem, sc_task only/], [{ shortDescription: 'x', impact: '5' }, /impact is 1/], [{ shortDescription: 'x', ticket: 'nope' }, /not a Jira key/]] as const)
    assert.match(await invokeGuarded(def('jobs_itsmCreate'), { ...bad, why: 'w' }, d), why);
  assert.match(await invokeGuarded(def('jobs_itsmCreate'), input, deps({ ports, mode: 'po' })), /PO mode and this tool is Dev only/);
});

test('End to end: a new incident is created with its group found by name, marked as written by J.O.B.S, linked to its Jira ticket; an unknown group or spend creates nothing', async () => {
  const r = await realHost();
  const out = await r.host.createRecord({ shortDescription: 'Payments time out', description: 'Since 09:00.', group: 'Payments', impact: '2', jira: 'abc-7' });
  assert.equal(out.ok, true, out.message);
  const row = (r.fake.tables.incident as FakeRow[]).at(-1)!;
  const v = (x: unknown): string => String(x && typeof x === 'object' ? (x as { value?: unknown }).value : x);
  assert.equal(v(row.short_description), 'Payments time out');
  assert.match(v(row.description), /Since 09:00\.[\s\S]*Written by J\.O\.B\.S/);
  assert.equal(v(row.impact), '2');
  assert.match(v(row.assignment_group), /^[0-9a-f]{32}$/, 'the group, by its sys_id');
  assert.equal(out.ok ? r.links.get(out.number)?.jira : undefined, 'ABC-7');
  const before = r.fake.writes().length;
  assert.match((await r.host.createRecord({ shortDescription: 'x', group: 'No Such Team' })).message, /No assignment group named 'No Such Team'/);
  assert.match((await r.host.createRecord({ shortDescription: 'Estimate $6.40 · 16% of the $41.20 left' })).message, /Nothing was created[\s\S]*never puts what it spends/);
  assert.equal(r.fake.writes().length, before, 'nothing more was written');
});

// ---- creating a ticket has its own rule, not the prod rule ---------------------------------------------------------------------

test('S10: Warn on prod-always-to-person does NOT remove the question about creating a ticket (itsm-create-asks is its own rule, Enforce by default); Warn on itsm-create-asks does', { timeout: 60_000 }, async () => {
  const input = { shortDescription: 'Bike rental payments time out', group: 'Payments', ticket: 'ABC-7', why: 'The person asked to open an incident.' };
  const rig = () => {
    const gates = new GateRegistry();
    const made: unknown[] = [];
    const ports: ItsmToolPorts = { ...fakePorts().ports, create: async (q) => (made.push(q), { ok: true, number: 'INC0099999', url: 'https://snow.example.test/x', message: 'Created INC0099999 for Payments.' }) };
    return { gates, made, d: deps({ ports, gates, asked: [] }) };
  };
  const warn = async (ids: string[], body: (lines: string[]) => Promise<void>): Promise<void> => {
    const lines: string[] = [];
    configureHardlines({ warn: () => ids, trace: (l) => lines.push(l) });
    try {
      await body(lines);
    } finally {
      resetHardlines();
    }
  };
  // Enforce (nothing warned): asked, nothing made.
  const a = rig();
  assert.match(await invokeGuarded(def('jobs_itsmCreate'), input, a.d), /asks the person/);
  assert.equal(a.made.length, 0);
  assert.equal(a.gates.pending().length, 1);
  // The PROD rule on Warn: the create question stays.
  await warn(['prod-always-to-person'], async () => {
    const b = rig();
    assert.match(await invokeGuarded(def('jobs_itsmCreate'), input, b.d), /asks the person/);
    assert.equal(b.made.length, 0, 'nothing was created behind the person');
    assert.equal(b.gates.pending().length, 1, 'the question is still on Needs you');
  });
  // Its own rule on Warn: the check approved, so it goes ahead, with an amber line naming the rule.
  await warn(['itsm-create-asks'], async (lines) => {
    const c = rig();
    assert.match(await invokeGuarded(def('jobs_itsmCreate'), input, c.d), /Created INC0099999/);
    assert.equal(c.made.length, 1);
    assert.equal(lines.filter((l) => /AMBER itsm-create-asks would refuse here/.test(l)).length, 1);
  });
});
