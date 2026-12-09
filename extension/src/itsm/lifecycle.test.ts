// The ITSM lifecycle over the real ServiceNow client on the in-memory instance and a stateful in-memory Jira. The rules it pins (each was flipped
// and seen to fail): a card writes nothing; every write is checked and marked; no spend in any text; the link is kept as soon as the Jira ticket exists
// (a retry resumes, never duplicates); a ticket made by J.O.B.S says "Needs start" until Start; a progress note is posted once per milestone; the
// report is never published without the approval; the ITSM ticket is resolved once even when the Jira half is retried.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira, restIssue } from '../jira/fakeJira.js';
import { MemoryLifecycleMemory, TicketLifecycle } from '../jira/lifecycle.js';
import type { JiraCreateInput, JiraRawIssue, JiraWrite } from '../jira/types.js';
import type { FakeRow } from '../servicenow/fakeSnow.js';
import { MemoryTransitionMemory } from '../viewers/transitions.js';
import { ItsmActions } from './actions.js';
import { cardDecision } from './focusInput.js';
import { ITSM_ACTS } from './host.js';
import { ItsmActivity, memoryActivityStore } from './activity.js';
import { ItsmLifecycle, defectDescription, progressText, whatAndWhy, type ItsmLifecyclePorts } from './lifecycle.js';
import { ItsmLinks, memoryLinkStore } from './links.js';
import { classifyItsm } from './model.js';
import { readItsm } from './read.js';
import { looksLikeRepro, rankRoutes, routingDecision } from './routing.js';
import { makeSnow, sid } from './testKit.js';
import type { ItsmRecord } from './types.js';

const NOW = Date.UTC(2026, 10, 16, 14, 30);

/** A Jira that remembers what was created, assigned and moved, so the lifecycle can read its writes back. */
class StatefulJira extends FakeJira {
  readonly made = new Map<string, { summary: string; description: string; assignee?: string }>();
  /** A Jira whose transition is accepted but does not move the ticket (a workflow that refuses silently). */
  stuck = false;
  async transition(key: string, to: Parameters<FakeJira['transition']>[1], write: Parameters<FakeJira['transition']>[2]) {
    const before = this.status.get(key);
    const t = await super.transition(key, to, write);
    if (this.stuck && /done|closed/i.test(t.to ?? t.name)) before === undefined ? this.status.delete(key) : this.status.set(key, before);
    return t;
  }
  async create(input: JiraCreateInput, write: JiraWrite) {
    const r = await super.create(input, write);
    this.made.set(r.key, { summary: input.summary, description: input.description });
    return r;
  }
  async assign(key: string, user: string, write: JiraWrite): Promise<void> {
    await super.assign(key, user, write);
    const m = this.made.get(key);
    if (m) m.assignee = user;
  }
  async issue(key: string): Promise<JiraRawIssue> {
    this.calls.push({ op: 'issue', args: { key } });
    const m = this.made.get(key);
    if (!m) throw new Error('HTTP 404');
    const status = this.status.get(key) ?? 'To Do';
    const category = /done/i.test(status) ? 'done' : /progress/i.test(status) ? 'indeterminate' : 'new';
    return restIssue(key, { summary: m.summary, description: m.description, status: { name: status, statusCategory: { key: category } }, ...(m.assignee ? { assignee: { name: m.assignee } } : {}) });
  }
}

interface RigOpts {
  mapping?: Record<string, { project?: string; repos?: string[] }>;
  asked?: string;
  autonomous?: string[];
  jiraFail?: Record<string, Error>;
  noJira?: boolean;
  defectIssueType?: string;
}

async function rig(o: RigOpts = {}) {
  const made = makeSnow();
  const sc = (made.fake.tables.sys_choice ??= []);
  sc.push(
    { sys_id: sid(211), name: 'incident', element: 'close_code', value: 'Solved (Permanently)', label: 'Solved (Permanently)', language: 'en', inactive: 'false' },
    { sys_id: sid(212), name: 'incident', element: 'close_code', value: 'Not solved', label: 'Not solved', language: 'en', inactive: 'false' },
  );
  made.fake.tables.incident = made.fake.tables.task;
  const snap = await readItsm(made.snow, { now: () => NOW });
  const jira = new StatefulJira({ createdKey: 'PAY-77', transitions: { default: [{ id: '11', name: 'In Progress' }, { id: '21', name: 'In Review' }, { id: '31', name: 'Done' }] }, ...(o.jiraFail ? { fail: o.jiraFail } : {}) });
  const memory = new MemoryLifecycleMemory();
  const life = new TicketLifecycle({ jira, config: () => ({ transitions: {}, autoTransitions: false }), memory, transitionMemory: new MemoryTransitionMemory(), chooseTransition: async () => undefined, notify: () => undefined, trace: () => undefined, now: () => NOW });
  const links = new ItsmLinks(memoryLinkStore(), () => NOW);
  const activity = new ItsmActivity(memoryActivityStore());
  const trace: string[] = [];
  const asks: string[] = [];
  const saved: Record<string, unknown> = {};
  const chat: string[] = [];
  let seq = 0;
  let mapping = { ...(o.mapping ?? {}) };
  const actions = new ItsmActions({
    client: () => made.snow,
    runId: () => `t-${++seq}`,
    activity: (c) => activity.add([c]),
    now: () => NOW,
  });
  const ports: ItsmLifecyclePorts = {
    actions,
    links,
    activity: (c) => activity.add([c]),
    snow: () => made.snow,
    jira: () => (o.noJira ? undefined : jira),
    jiraLife: () => (o.noJira ? undefined : life),
    mapping: () => mapping,
    askProject: async (g) => (asks.push(g), o.asked),
    saveMapping: (g, project) => void ((mapping = { ...mapping, [g]: { project, repos: [] } }), (saved[g] = project)),
    groups: () => snap.groups.map((g) => g.name).concat(['Network']),
    recordOf: (n) => snap.records.find((r) => r.number === n),
    detailText: () => 'Steps to reproduce: pay twice. Error: HTTP 500 on /pay.',
    ...(o.defectIssueType !== undefined ? { defectIssueType: () => o.defectIssueType } : {}),
    ...(o.autonomous ? { autonomous: (s) => o.autonomous!.includes(s) } : {}),
    sendToChat: async (n, text) => (chat.push(`${n}: ${text}`), { ok: true }),
    runId: () => `lc-${++seq}`,
    now: () => NOW,
    trace: (l) => trace.push(l),
    changed: () => undefined,
  };
  const lc = new ItsmLifecycle(ports);
  const row = (made.fake.tables.task as FakeRow[]).find((r) => r.number === 'INC0000001')!;
  const rec = snap.records.find((r) => r.number === 'INC0000001') as ItsmRecord;
  return { ...made, ports, jira, life, links, activity, actions, lc, asks, saved, chat, trace, row, rec, memory, snap };
}

const stateOf = (row: FakeRow): string => (row.state as { value: string }).value;
const lines = (r: Awaited<ReturnType<typeof rig>>, n = 'INC0000001'): string[] => r.activity.of(n).map((l) => l.text);
const triage = { verdict: 'defect', reason: 'The payment call retries forever.', cause: 'The retry loop has no limit.' };

// ---------------------------------------------------------------------------------------------------------------------- M1

test('Triage ends by recording a result: the row reads Needs routing, an Activity line says so, and nothing is written to ServiceNow', async () => {
  const r = await rig();
  const out = r.lc.recordTriage('inc0000001', triage);
  assert.equal(out.ok, true);
  assert.equal(r.links.get('INC0000001')?.needs, 'routing');
  assert.equal(r.links.get('INC0000001')?.triaged, true);
  assert.match(lines(r)[0]!, /Triage finished: defect\. Needs routing/);
  assert.deepEqual(r.fake.writes(), []);
  const c = classifyItsm(r.rec, { now: NOW, link: r.links.get('INC0000001')! });
  assert.equal(c.label, 'Needs routing');
  assert.equal(c.need, 'routing');
});

test('a triage result with spend in it, an odd verdict, no reason, or a ticket that already has its Jira ticket is refused and records nothing', async () => {
  const r = await rig();
  assert.equal(r.lc.recordTriage('INC0000001', { verdict: 'defect', reason: 'Remaining Budget: $41.20' }).ok, false);
  assert.equal(r.lc.recordTriage('INC0000001', { verdict: 'perhaps', reason: 'x' }).ok, false);
  assert.equal(r.lc.recordTriage('INC0000001', { verdict: 'defect', reason: '   ' }).ok, false);
  assert.equal(r.links.get('INC0000001'), undefined);
  r.links.set('INC0000001', { jira: 'PAY-1' });
  assert.match(r.lc.recordTriage('INC0000001', triage).message, /already has its Jira ticket/);
  assert.equal(r.links.get('INC0000001')?.needs, undefined);
});

test('the routing options are ranked by the evidence: the agent verdict leads, and without one the class, the mapping and the reproduction decide', () => {
  const base = { className: 'Incident', group: 'Payments', mappedProject: 'PAY', hasRepro: true };
  assert.equal(rankRoutes({ ...base, triage: { verdict: 'answer', reason: 'x', at: 1 } })[0]!.id, 'answer');
  assert.equal(rankRoutes({ ...base, triage: { verdict: 'reassign', reason: 'x', group: 'Network', at: 1 } })[0]!.id, 'reassign');
  assert.equal(rankRoutes(base)[0]!.id, 'defect');
  assert.equal(rankRoutes({ className: 'Requested Item', hasRepro: false })[0]!.id, 'answer');
  assert.equal(rankRoutes({ className: 'Change Request', hasRepro: false })[0]!.id, 'defect', 'ties keep the usual order');
  const ranked = rankRoutes({ ...base, triage: { verdict: 'other', reason: 'x', at: 1 } });
  assert.equal(ranked.at(-1)!.id, 'other', 'Other is always last');
  assert.ok(!ranked.at(-1)!.lead, 'and never the recommendation');
  assert.equal(ranked.filter((o) => o.lead).length, 1);
  assert.equal(looksLikeRepro('Steps to reproduce: click pay'), true);
  assert.equal(looksLikeRepro('Please reset my password'), false);
});

test('the routing card is the shipped decision card: the lead option is flagged, four buttons, Other last, one primary', async () => {
  const r = await rig({ mapping: { Payments: { project: 'PAY' } } });
  assert.equal(r.lc.routingCard('INC0000001'), undefined, 'no card before triage ends');
  r.lc.recordTriage('INC0000001', triage);
  const d = r.lc.routingCard('INC0000001')!;
  assert.equal(d.label, 'Needs routing');
  assert.equal(d.options!.length, 4);
  assert.equal(d.options![0]!.lead, true);
  assert.match(d.options![0]!.name, /Defect/);
  assert.match(d.options![0]!.note, /PAY/);
  assert.equal(d.options!.at(-1)!.name, 'Other');
  assert.deepEqual(d.buttons.map((b) => b.data), ['defect', 'reassign', 'answer', 'other']);
  assert.ok(d.buttons.every((b) => b.id === 'itsm-route'));
  assert.equal(d.buttons.filter((b) => b.primary).length, 1);
  assert.match(routingDecision('INC1', rankRoutes({ className: '', hasRepro: false })).foot ?? '', /Nothing is written yet/);
});

test('"Other" puts the person\'s text into the ITSM chat and writes nothing; the routing card stays', async () => {
  const r = await rig();
  r.lc.recordTriage('INC0000001', triage);
  await r.lc.route('INC0000001', 'other');
  const card = r.actions.cardOf('INC0000001')!;
  assert.equal(card.kind, 'route-other');
  assert.equal((await r.actions.confirm(card.id, { text: '   ' })).ok, false, 'an empty instruction is not sent');
  const out = await r.actions.confirm(card.id, { text: 'Ask the caller for the HAR file first.' });
  assert.equal(out.ok, true);
  assert.deepEqual(r.chat, ['INC0000001: Ask the caller for the HAR file first.']);
  assert.deepEqual(r.fake.writes(), []);
  assert.equal(r.links.get('INC0000001')?.needs, 'routing');
});

// ---------------------------------------------------------------------------------------------------------------------- M2

test('the defect card writes NOTHING until it is confirmed; the confirmation creates the ticket in the mapped project, In Progress, assigned to me, linked both ways', async () => {
  const r = await rig({ mapping: { Payments: { project: 'PAY' } } });
  r.lc.recordTriage('INC0000001', triage);
  assert.deepEqual(await r.lc.route('INC0000001', 'defect'), { ok: true });
  const card = r.actions.cardOf('INC0000001')!;
  assert.equal(card.kind, 'route-defect');
  assert.match(card.title, /Create a Jira ticket in PAY/);
  assert.deepEqual(r.fake.writes(), []);
  assert.deepEqual(r.jira.writes(), [], 'the card is a question: Jira was not touched either');
  assert.equal(r.asks.length, 0, 'a mapped group is not asked');
  const out = await r.actions.confirm(card.id);
  assert.equal(out.ok, true, JSON.stringify(out));
  const create = r.jira.of('create')[0]!.args as unknown as JiraCreateInput;
  assert.equal(create.projectKey, 'PAY');
  assert.equal(create.issueType, 'Bug');
  assert.match(create.summary, /^\[INC0000001\] /);
  for (const part of ['INC0000001', '## Summary', '## Impact', '## Reproduction and notes', 'Cause found in triage', 'The retry loop has no limit.']) assert.ok(create.description.includes(part), part);
  assert.equal(r.jira.status.get('PAY-77'), 'In Progress');
  assert.equal(r.jira.made.get('PAY-77')!.assignee, 'alice');
  const note = r.fake.journal.at(-1)!;
  assert.equal(note.field, 'work_notes');
  assert.match(note.text, /PAY-77/);
  assert.match(note.text, /Written by J\.O\.B\.S/, 'the ITSM write carries the provenance marker');
  const link = r.links.get('INC0000001')!;
  assert.equal(link.jira, 'PAY-77');
  assert.equal(link.made, true);
  assert.equal(link.needs, undefined);
  assert.equal(r.links.itsmOf('PAY-77'), 'INC0000001', 'the counterpart folding (B2a) takes over from the stored pair');
  assert.ok(lines(r).some((l) => /PAY-77 is In Progress and assigned to you; INC0000001 names it\. Needs start/.test(l)));
});

test('The defect is created as the issue type of jobs.itsm.defectIssueType; unset or empty means Bug', async () => {
  for (const [setting, expected] of [['Defect', 'Defect'], ['', 'Bug'], [undefined, 'Bug']] as const) {
    const r = await rig({ mapping: { Payments: { project: 'PAY' } }, ...(setting === undefined ? {} : { defectIssueType: setting }) });
    r.lc.recordTriage('INC0000001', triage);
    await r.lc.route('INC0000001', 'defect');
    const out = await r.actions.confirm(r.actions.cardOf('INC0000001')!.id);
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal((r.jira.of('create')[0]!.args as unknown as JiraCreateInput).issueType, expected, `setting ${JSON.stringify(setting)}`);
  }
});

test('a ticket J.O.B.S made says Needs start until Start, even though Jira says In Progress; one that is not made by J.O.B.S still reads the Jira status', () => {
  const rec = { ...({} as ItsmRecord), number: 'INC1', state: { value: '2', label: 'In Progress' }, assignee: { sysId: 'a', name: 'Alice' }, assignedToMe: true, sla: [], shortDescription: 'x', holdReason: undefined } as ItsmRecord;
  const cp = { key: 'PAY-77', status: 'In Progress', runStarted: false, prs: [], repos: 1 };
  assert.equal(classifyItsm(rec, { now: NOW, link: { jira: 'PAY-77', made: true }, counterpart: cp }).label, 'Needs start');
  assert.equal(classifyItsm(rec, { now: NOW, link: { jira: 'PAY-77' }, counterpart: cp }).label, 'Fixing');
  assert.equal(classifyItsm(rec, { now: NOW, link: { jira: 'PAY-77', made: true }, counterpart: { ...cp, runStarted: true } }).label, 'Fixing', 'Start moves it on');
});

test('an unmapped group is asked ONCE, the answer is saved as the mapping, and the next defect of the group does not ask', async () => {
  const r = await rig({ asked: 'pay' });
  r.lc.recordTriage('INC0000001', triage);
  await r.lc.route('INC0000001', 'defect');
  assert.deepEqual(r.asks, ['Payments']);
  assert.deepEqual(r.saved, { Payments: 'PAY' });
  assert.match(r.actions.cardOf('INC0000001')!.title, /in PAY/);
  r.actions.cancel(r.actions.cardOf('INC0000001')!.id);
  await r.lc.route('INC0000001', 'defect');
  assert.equal(r.asks.length, 1, 'asked once');
});

test('no project answer, or a key that is not one, makes no card and no ticket', async () => {
  const none = await rig();
  assert.equal((await none.lc.route('INC0000001', 'defect')).ok, false);
  assert.equal(none.actions.cardOf('INC0000001'), undefined);
  const bad = await rig({ asked: 'not a key!' });
  assert.equal((await bad.lc.route('INC0000001', 'defect')).ok, false);
  assert.deepEqual(bad.jira.of('create'), []);
});

test('a failure after the ticket exists keeps the link, and pressing again RESUMES: no second Jira ticket, the rest is finished', async () => {
  const r = await rig({ mapping: { Payments: { project: 'PAY' } }, jiraFail: { transition: new Error('Jira is down') } });
  r.lc.recordTriage('INC0000001', triage);
  await r.lc.route('INC0000001', 'defect');
  const card = r.actions.cardOf('INC0000001')!;
  const first = await r.actions.confirm(card.id);
  assert.equal(first.ok, false);
  assert.match(first.message, /PAY-77 exists and is linked/);
  assert.equal(r.links.get('INC0000001')?.jira, 'PAY-77', 'linked as soon as it existed');
  assert.equal(r.actions.get(card.id)?.error !== undefined, true, 'the card stays so nothing typed is lost');
  // Jira recovers.
  (r.jira as unknown as { setup: { fail: Record<string, Error> } }).setup.fail = {};
  const second = await r.actions.confirm(card.id);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(r.jira.of('create').length, 1, 'never a second ticket');
  assert.equal(r.jira.status.get('PAY-77'), 'In Progress');
  assert.equal(r.fake.journal.filter((j) => /PAY-77/.test(j.text)).length, 1, 'the work note is written once');
});

test('spend or budget in the Jira description is refused at the confirmation and nothing is written anywhere', async () => {
  const r = await rig({ mapping: { Payments: { project: 'PAY' } } });
  r.lc.recordTriage('INC0000001', triage);
  await r.lc.route('INC0000001', 'defect');
  const card = r.actions.cardOf('INC0000001')!;
  const out = await r.actions.confirm(card.id, { text: 'Fix it. Remaining Budget: $41.20' });
  assert.equal(out.ok, false);
  assert.match(out.message, /never puts what it spends/);
  assert.deepEqual(r.jira.writes(), []);
  assert.deepEqual(r.fake.writes(), []);
});

test('with the defect step autonomous the same checked writes run with no card', async () => {
  const r = await rig({ mapping: { Payments: { project: 'PAY' } }, autonomous: ['defect'] });
  r.lc.recordTriage('INC0000001', triage);
  await r.lc.route('INC0000001', 'defect');
  assert.equal(r.actions.cardOf('INC0000001'), undefined);
  assert.equal(r.links.get('INC0000001')?.jira, 'PAY-77');
  assert.equal(r.jira.status.get('PAY-77'), 'In Progress');
});

test('without Jira connected the defect route says so and creates nothing', async () => {
  const r = await rig({ noJira: true, mapping: { Payments: { project: 'PAY' } } });
  const out = await r.lc.route('INC0000001', 'defect');
  assert.equal(out.ok, false);
  assert.match(out.message ?? '', /Jira is not set up/);
});

test('reassign: the card offers the suggested group first; the write moves the group, clears me, and is checked', async () => {
  const r = await rig();
  r.lc.recordTriage('INC0000001', { verdict: 'reassign', reason: 'It is a network fault.', group: 'Network' });
  await r.lc.route('INC0000001', 'reassign');
  const card = r.actions.cardOf('INC0000001')!;
  assert.equal(card.choices![0]!.value, 'Network');
  assert.ok(!card.choices!.some((c) => c.value === 'Payments'), 'not its own group');
  assert.deepEqual(r.fake.writes(), []);
  assert.equal((await r.actions.confirm(card.id, { choice: 'Nowhere' })).ok, false, 'a group that is not on the card is refused');
  const out = await r.actions.confirm(card.id, { choice: 'Network', text: 'Looks like the switch.' });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal((r.row.assignment_group as { value: string }).value, 'd4'.repeat(16), 'the group is Network now');
  assert.equal(r.row.assigned_to === undefined || (r.row.assigned_to as { value: string }).value === '', true, 'and I am unassigned');
  assert.match(r.fake.journal.at(-1)!.text, /Looks like the switch\./);
  assert.equal(r.links.get('INC0000001')?.needs, undefined);
});

test('Answer, then resolve: click 1 posts the reply as a verified comment ONLY (the ticket stays open); click 2 is a second card with its OWN text and resolves with the instance\'s code', async () => {
  const r = await rig();
  r.lc.recordTriage('INC0000001', { verdict: 'answer', reason: 'A how-to question.', reply: 'Use the reset link on the sign-in page.', notes: 'Explained the reset link.' });
  await r.lc.route('INC0000001', 'answer');
  const card = r.actions.cardOf('INC0000001')!;
  assert.equal(card.kind, 'route-answer');
  assert.equal(card.text, 'Use the reset link on the sign-in page.');
  assert.equal(card.choices, undefined, 'the answer card has no resolution code');
  assert.deepEqual(r.fake.writes(), [], 'the click writes nothing');
  const out = await r.actions.confirm(card.id);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(r.fake.journal.at(-1)!.field, 'comments');
  assert.match(r.fake.journal.at(-1)!.text, /Use the reset link/);
  assert.notEqual(stateOf(r.row), '6', 'NOT resolved by the first click');
  assert.ok(r.row.close_code === undefined || (r.row.close_code as { value?: string }).value === '', 'no resolution code yet');
  assert.ok(lines(r).some((l) => /You answered INC0000001 \(reply posted\); it is still open/.test(l)));
  assert.ok(r.links.get('INC0000001')!.answered);
  // click 2: a card of its own, its own text (the notes draft, never the reply), the instance's codes
  const rc = r.actions.cardOf('INC0000001')!;
  assert.equal(rc.kind, 'route-resolve');
  assert.equal(rc.text, 'Explained the reset link.');
  assert.notEqual(rc.text, card.text);
  assert.deepEqual(rc.choices!.map((c) => c.value), ['Solved (Permanently)', 'Not solved']);
  const res = await r.actions.confirm(rc.id, { choice: 'Solved (Permanently)', text: 'Resolved: reset link explained to the caller.' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(stateOf(r.row), '6');
  assert.ok(r.row.close_code !== undefined, 'the resolution code was written');
  assert.equal(r.fake.journal.filter((j) => /Use the reset link/.test(j.text)).length, 1, 'the reply was posted exactly once');
  assert.ok(lines(r).some((l) => /You resolved INC0000001/.test(l)));
  assert.equal(r.links.get('INC0000001')?.answered, undefined);
  assert.equal(r.links.get('INC0000001')?.needs, undefined);
});

test('The Resolve card starts empty when the triage left no notes draft (never the reply copied); a resolve needs its own notes', async () => {
  const r = await rig();
  r.lc.recordTriage('INC0000001', { verdict: 'answer', reason: 'x', reply: 'The reply.' });
  await r.lc.route('INC0000001', 'answer');
  await r.actions.confirm(r.actions.cardOf('INC0000001')!.id);
  const rc = r.actions.cardOf('INC0000001')!;
  assert.equal(rc.kind, 'route-resolve');
  assert.equal(rc.text, '');
  const out = await r.actions.confirm(rc.id, { choice: 'Solved (Permanently)' });
  assert.equal(out.ok, false, 'empty notes are refused');
  assert.notEqual(stateOf(r.row), '6');
});

test('Answering without resolving: cancel the Resolve card, the ticket stays open; the routing card now offers Resolve, and a retry never posts the reply twice', async () => {
  const r = await rig();
  r.lc.recordTriage('INC0000001', { verdict: 'answer', reason: 'x', reply: 'Use the link.' });
  await r.lc.route('INC0000001', 'answer');
  await r.actions.confirm(r.actions.cardOf('INC0000001')!.id);
  r.actions.cancel(r.actions.cardOf('INC0000001')!.id); // Cancel on the Resolve card
  assert.equal(r.actions.cardOf('INC0000001'), undefined);
  assert.notEqual(stateOf(r.row), '6');
  assert.equal(r.links.get('INC0000001')?.needs, 'routing');
  const d = r.lc.routingCard('INC0000001')!;
  assert.equal(d.buttons.find((b) => b.data === 'answer')!.label, 'Resolve');
  assert.equal(r.fake.journal.filter((j) => /Use the link/.test(j.text)).length, 1);
  // pressing the route again (also after a reload: a new lifecycle over the same links) opens the Resolve card, never the Answer card
  const a2 = new ItsmActions({ client: () => r.snow, runId: () => 'reload', now: () => NOW });
  const lc2 = new ItsmLifecycle({ ...r.ports, actions: a2 });
  await lc2.route('INC0000001', 'answer');
  assert.equal(a2.cardOf('INC0000001')!.kind, 'route-resolve');
  assert.equal(r.fake.journal.filter((j) => /Use the link/.test(j.text)).length, 1, 'never twice');
});

test('The routing option reads "Answer, then resolve"', async () => {
  const r = await rig();
  r.lc.recordTriage('INC0000001', triage);
  const d = r.lc.routingCard('INC0000001')!;
  assert.ok(d.options!.some((o) => o.name === 'Answer, then resolve'));
  assert.equal(d.buttons.find((b) => b.data === 'answer')!.label, 'Answer, then resolve');
});

test('answering with spend in the reply is refused before any write; so is spend in the resolution notes', async () => {
  const r = await rig();
  await r.lc.route('INC0000001', 'answer');
  const out = await r.actions.confirm(r.actions.cardOf('INC0000001')!.id, { text: 'Done. This cost 12 credits used.' });
  assert.equal(out.ok, false);
  assert.deepEqual(r.fake.writes(), []);
  const ok = await r.actions.confirm(r.actions.cardOf('INC0000001')!.id, { text: 'Use the link.' });
  assert.equal(ok.ok, true);
  const bad = await r.actions.confirm(r.actions.cardOf('INC0000001')!.id, { choice: 'Solved (Permanently)', text: 'Remaining Budget: $41.20' });
  assert.equal(bad.ok, false);
  assert.notEqual(stateOf(r.row), '6');
});

// ---------------------------------------------------------------------------------------------------------------------- M3

async function withDefect(o: RigOpts = {}) {
  const r = await rig({ mapping: { Payments: { project: 'PAY' } }, ...o });
  r.lc.recordTriage('INC0000001', triage);
  await r.lc.route('INC0000001', 'defect');
  if (r.actions.cardOf('INC0000001')) await r.actions.confirm(r.actions.cardOf('INC0000001')!.id);
  return r;
}

test('a milestone of a Jira ticket that is not an ITSM ticket\'s does nothing', async () => {
  const r = await withDefect();
  assert.deepEqual(await r.lc.milestone('XYZ-1', 'fix-ready'), { status: 'not-itsm' });
  assert.equal(r.actions.cardOf('INC0000001'), undefined);
});

test('a progress note is a card first (nothing written); confirming writes ONE marked work note, adds an Activity line, and the same milestone is not offered twice', async () => {
  const r = await withDefect();
  const before = r.fake.journal.length;
  assert.equal((await r.lc.milestone('PAY-77', 'fix-ready', { branch: 'fix/PAY-77' })).status, 'offered');
  const card = r.actions.cardOf('INC0000001')!;
  assert.equal(card.kind, 'progress');
  assert.match(card.text!, /a fix for this ticket is ready on branch fix\/PAY-77/);
  assert.equal(r.fake.journal.length, before, 'the card wrote nothing');
  const out = await r.actions.confirm(card.id);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(r.fake.journal.length, before + 1);
  assert.match(r.fake.journal.at(-1)!.text, /Written by J\.O\.B\.S/);
  assert.ok(lines(r)[0]!.startsWith('Progress posted on INC0000001'));
  assert.equal((await r.lc.milestone('PAY-77', 'fix-ready')).status, 'already');
  assert.equal(r.actions.cardOf('INC0000001'), undefined);
});

test('three milestones collect into one waiting note, which marks all three as posted when written', async () => {
  const r = await withDefect();
  await r.lc.milestone('PAY-77', 'fix-ready', { branch: 'b' });
  await r.lc.milestone('PAY-77', 'pr-opened', { url: 'https://gh.test/o/r/pull/9', title: 'Fix retries' });
  assert.equal(r.actions.cardsOf('INC0000001').filter((c) => c.kind === 'progress').length, 1);
  const card = r.actions.cardOf('INC0000001')!;
  assert.match(card.text!, /ready on branch b[\s\S]*pull\/9/);
  await r.actions.confirm(card.id);
  assert.deepEqual([...(r.links.get('INC0000001')!.posted ?? [])].sort(), ['fix-ready', 'named', 'pr-opened']);
});

test('with the progress step autonomous the note is written at once, checked, no card; spend in a note is still refused', async () => {
  const r = await withDefect({ autonomous: ['progress'] });
  const before = r.fake.journal.length;
  const out = await r.lc.milestone('PAY-77', 'pr-opened', { url: 'https://gh.test/o/r/pull/9', title: 'Fix retries' });
  assert.equal(out.status, 'posted');
  assert.equal(r.fake.journal.length, before + 1);
  const bad = await r.lc.milestone('PAY-77', 'merged', { url: 'https://gh.test/o/r/pull/9?note=Remaining Budget: $41.20', title: 'Fix' });
  assert.equal(bad.status, 'failed');
  assert.equal(r.fake.journal.length, before + 1, 'the refused note was not sent');
});

test('A progress note waiting on its card survives a reload: the card is offered again from the stored draft, writes once, and never without the click', async () => {
  const r = await withDefect();
  await r.lc.milestone('PAY-77', 'fix-ready', { branch: 'fix/PAY-77' });
  const waiting = r.actions.cardOf('INC0000001')!.text!;
  const before = r.fake.journal.length;
  // The reload: a new actions queue and a new lifecycle over the same stored links; nothing of the old card is in memory.
  const actions2 = new ItsmActions({ client: () => r.snow, runId: () => 'reload', now: () => NOW });
  const lc2 = new ItsmLifecycle({ ...r.ports, actions: actions2 });
  assert.equal(actions2.cardOf('INC0000001'), undefined, 'a fresh window has no card yet');
  await lc2.ensureProgressCard('INC0000001');
  const card = actions2.cardOf('INC0000001')!;
  assert.equal(card.kind, 'progress');
  assert.equal(card.text, waiting);
  assert.equal(r.fake.journal.length, before, 'offering the card wrote nothing');
  await lc2.ensureProgressCard('INC0000001'); // a second look does not stack a second card
  assert.equal(actions2.cardsOf('INC0000001').filter((c) => c.kind === 'progress').length, 1);
  assert.equal((await actions2.confirm(card.id)).ok, true);
  assert.equal(r.fake.journal.length, before + 1, 'one note written');
  assert.equal(r.links.get('INC0000001')!.pendingProgress, undefined, 'nothing is pending any more');
  await lc2.ensureProgressCard('INC0000001');
  assert.equal(actions2.cardOf('INC0000001'), undefined, 'a posted note is not offered again');
  assert.equal((await lc2.milestone('PAY-77', 'fix-ready')).status, 'already');
  assert.equal(r.fake.journal.length, before + 1, 'never twice');
});

test('A stored draft whose milestone was posted meanwhile is dropped, not offered; an autonomous reload still only offers a card', async () => {
  const r = await withDefect();
  await r.lc.milestone('PAY-77', 'fix-ready', { branch: 'b' });
  r.links.set('INC0000001', { posted: ['fix-ready'] });
  const a2 = new ItsmActions({ client: () => r.snow, runId: () => 'reload', now: () => NOW });
  const lc2 = new ItsmLifecycle({ ...r.ports, actions: a2, autonomous: () => true });
  await lc2.ensureProgressCard('INC0000001');
  assert.equal(a2.cardOf('INC0000001'), undefined);
  assert.equal(r.links.get('INC0000001')!.pendingProgress, undefined);
  r.links.set('INC0000001', { pendingProgress: { kinds: ['pr-opened'], text: 'a note' } });
  const before = r.fake.journal.length;
  await lc2.ensureProgressCard('INC0000001');
  assert.equal(a2.cardOf('INC0000001')?.kind, 'progress', 'a card, not a write');
  assert.equal(r.fake.journal.length, before, 'no consent, no write');
});

test('"Not now" keeps the card (it returns after a reload); "Don\'t post" is gone for good for that milestone: not offered after a reload, not offered again, one Activity line, nothing written', async () => {
  const r = await withDefect();
  await r.lc.milestone('PAY-77', 'fix-ready', { branch: 'fix/PAY-77' });
  const before = r.fake.journal.length;
  // Not now = the old decline: the card goes, the stored draft stays, the card returns
  r.actions.cancel(r.actions.cardOf('INC0000001')!.id);
  await r.lc.ensureProgressCard('INC0000001');
  assert.equal(r.actions.cardOf('INC0000001')?.kind, 'progress', 'Not now: the card returns');
  // Don't post
  const out = r.lc.dismissProgress('INC0000001');
  assert.deepEqual(out.dismissed, ['fix-ready']);
  assert.equal(r.actions.cardOf('INC0000001'), undefined);
  assert.equal(r.fake.journal.length, before, 'nothing written');
  assert.equal(lines(r).filter((l) => l === 'Progress note not posted (fix ready)').length, 1);
  assert.equal(r.links.get('INC0000001')!.pendingProgress, undefined);
  const a2 = new ItsmActions({ client: () => r.snow, runId: () => 'reload', now: () => NOW });
  const lc2 = new ItsmLifecycle({ ...r.ports, actions: a2 });
  await lc2.ensureProgressCard('INC0000001');
  assert.equal(a2.cardOf('INC0000001'), undefined, 'a reload does not bring it back');
  assert.equal((await lc2.milestone('PAY-77', 'fix-ready', { branch: 'fix/PAY-77' })).status, 'dismissed');
  assert.equal(a2.cardOf('INC0000001'), undefined, 'never offered again');
  assert.equal(r.fake.journal.length, before, 'and never posted');
  // another milestone is still offered
  assert.equal((await lc2.milestone('PAY-77', 'pr-opened', { url: 'https://gh.test/o/r/pull/9', title: 'Fix' })).status, 'offered');
  assert.equal(a2.cardOf('INC0000001')?.kind, 'progress');
  assert.doesNotMatch(a2.cardOf('INC0000001')!.text!, /a fix for this ticket is ready/);
});

test('The progress card has three buttons: Add work note, Not now, Don\'t post (the act is wired)', async () => {
  const r = await withDefect();
  await r.lc.milestone('PAY-77', 'fix-ready');
  const d = cardDecision(r.actions.cardOf('INC0000001')!);
  assert.deepEqual(d.buttons.map((b) => b.label), ['Add work note', 'Not now', "Don't post"]);
  assert.deepEqual(d.buttons.map((b) => b.id), ['itsm-confirm', 'itsm-cancel', 'itsm-dismiss']);
  assert.ok(ITSM_ACTS.has('itsm-dismiss'));
});

test('the progress texts name the Jira key and never carry spend', () => {
  for (const k of ['fix-ready', 'pr-opened', 'merged'] as const) {
    const t = progressText(k, 'PAY-77', { url: 'https://x/pull/1', title: 'Fix', branch: 'b' });
    assert.match(t, /PAY-77/);
    assert.doesNotMatch(t, /\$|credit|budget/i);
  }
});

// ---------------------------------------------------------------------------------------------------------------------- M4

const PR = { repo: 'acme/pay-api', number: 9, url: 'https://gh.test/acme/pay-api/pull/9', title: '[PAY-77] Stop the retry loop', sha: 'abc123' };

test('a merge of a ticket that is not an ITSM ticket\'s is left to the Jira lifecycle (false)', async () => {
  const r = await withDefect();
  assert.equal(await r.lc.onMerged('XYZ-1', PR), false);
});

test('on merge the report is drafted, the row reads Needs approval, the approval card comes before the merged progress note, and NOTHING is published', async () => {
  const r = await withDefect();
  const snowBefore = r.fake.writes().length;
  const jiraBefore = r.jira.writes().length;
  assert.equal(await r.lc.onMerged('PAY-77', PR), true);
  const link = r.links.get('INC0000001')!;
  assert.equal(link.needs, 'approval');
  assert.equal(link.report!.pr.number, 9);
  for (const part of ['# What and why: INC0000001', '## Cause', 'The retry loop has no limit.', '## Fix', '## Pull request', '## Tests', 'PAY-77', 'pull/9']) assert.ok(link.report!.text.includes(part), part);
  assert.doesNotMatch(link.report!.text, /\$\s?\d|credits?|budget/i, 'no spend in the report');
  assert.equal(r.actions.cardsOf('INC0000001').map((c) => c.kind)[0], 'publish', 'the approval shows first');
  const rec = classifyItsm(r.rec, { now: NOW, link, counterpart: { key: 'PAY-77', status: 'In Progress', runStarted: true, prs: [], repos: 1 } });
  assert.equal(rec.label, 'Needs approval');
  assert.equal(r.fake.writes().length, snowBefore, 'drafting writes nothing to ServiceNow');
  assert.equal(r.jira.writes().length, jiraBefore, 'nor to Jira');
  assert.ok(lines(r).some((l) => /the What-and-Why report for INC0000001 is drafted\. Needs approval/.test(l)));
  assert.equal(await r.lc.onMerged('PAY-77', PR), true);
  assert.equal(r.actions.cardsOf('INC0000001').filter((c) => c.kind === 'publish').length, 1, 'the same merge is drafted once');
});

test('approving publishes: resolution notes + the instance\'s code resolve the ITSM ticket, a Jira comment closes the Jira ticket, both checked, both get Activity lines, the item can then leave', async () => {
  const r = await withDefect();
  await r.lc.onMerged('PAY-77', PR);
  const card = r.actions.cardsOf('INC0000001').find((c) => c.kind === 'publish')!;
  assert.deepEqual(card.choices!.map((c) => c.value), ['Solved (Permanently)', 'Not solved'], 'the resolution codes are the instance\'s');
  const out = await r.actions.confirm(card.id, { choice: 'Solved (Permanently)', text: `${card.text}\n\nThanks for the report.` });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(stateOf(r.row), '6');
  const resolved = r.fake.journal.length;
  assert.ok(resolved > 0);
  assert.equal(r.jira.status.get('PAY-77'), 'Done');
  const transition = r.jira.of('transition').at(-1)!.args as { comment?: string };
  assert.match(transition.comment ?? '', /Thanks for the report\./, 'the approved text, as edited, went to Jira');
  const link = r.links.get('INC0000001')!;
  assert.equal(link.needs, undefined);
  assert.equal(link.report!.snow, true);
  assert.equal(link.report!.jira, true);
  assert.ok(lines(r).some((l) => /INC0000001 resolved with the approved report \(Solved \(Permanently\)\)/.test(l)));
  assert.ok(lines(r).some((l) => /PAY-77 commented and closed with the approved report/.test(l)));
  const closed = classifyItsm({ ...r.rec, state: { value: '6', label: 'Resolved' } }, { now: NOW, link });
  assert.equal(closed.phase, 'resolved', 'read-only until Closed (B2a phase rules)');
});

test('the approval card cannot publish spend: the edited report is checked at the confirmation and nothing is written', async () => {
  const r = await withDefect();
  await r.lc.onMerged('PAY-77', PR);
  const card = r.actions.cardsOf('INC0000001').find((c) => c.kind === 'publish')!;
  const before = r.jira.writes().length;
  const out = await r.actions.confirm(card.id, { choice: 'Solved (Permanently)', text: 'Fixed. Estimate $6.40 · 16% of the $41.20 left' });
  assert.equal(out.ok, false);
  assert.equal(stateOf(r.row), '2');
  assert.equal(r.jira.writes().length, before);
});

test('when the Jira half fails the ITSM ticket is already resolved: the retry resolves nothing twice and finishes Jira', async () => {
  const r = await withDefect();
  await r.lc.onMerged('PAY-77', PR);
  const card = r.actions.cardsOf('INC0000001').find((c) => c.kind === 'publish')!;
  const jiraSetup = (r.jira as unknown as { setup: { fail?: Record<string, Error> } }).setup;
  jiraSetup.fail = { comment: new Error('Jira is down'), transition: new Error('Jira is down') };
  const first = await r.actions.confirm(card.id, { choice: 'Solved (Permanently)' });
  assert.equal(first.ok, false);
  assert.match(first.message, /INC0000001 is resolved, but PAY-77 was not closed/);
  assert.equal(stateOf(r.row), '6');
  const journalAfterFirst = r.fake.journal.length;
  const modAfterFirst = r.row.sys_mod_count;
  jiraSetup.fail = {};
  const second = await r.actions.confirm(card.id, { choice: 'Solved (Permanently)' });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(r.row.sys_mod_count, modAfterFirst, 'ServiceNow was not written a second time');
  assert.equal(r.fake.journal.length, journalAfterFirst);
  assert.equal(r.jira.status.get('PAY-77'), 'Done');
});

test('a reload rebuilds the approval card from the stored draft', async () => {
  const r = await withDefect();
  await r.lc.onMerged('PAY-77', PR);
  r.actions.cancel(r.actions.cardsOf('INC0000001').find((c) => c.kind === 'publish')!.id);
  assert.equal(r.actions.cardOf('INC0000001')?.kind === 'publish', false);
  await r.lc.ensureApprovalCard('INC0000001');
  assert.equal(r.actions.cardsOf('INC0000001').find((c) => c.kind === 'publish')!.text, r.links.get('INC0000001')!.report!.text);
});

test('the report is in the lab\'s report style and says what it does not know instead of inventing it', () => {
  const t = whatAndWhy({ number: 'INC1', summary: 'Pay fails', jira: 'PAY-1', pr: { repo: 'a/b', number: 3, title: 'Fix pay' } });
  assert.match(t, /^# What and why: INC1/);
  assert.match(t, /\*\*For:\*\*/);
  assert.match(t, /\| ITSM ticket \| INC1 \|/);
  assert.match(t, /did not record a separate cause/);
  assert.match(t, /pipeline ran validation, tests and checks/);
});

test('the Jira description carries the ITSM number, the impact and the journal as the reproduction, with the link back', () => {
  const d = defectDescription(
    { number: 'INC9', table: 'incident', sysId: 's', className: 'Incident', shortDescription: 'Pay fails', description: 'It fails.', state: { value: '2', label: 'In Progress' }, priority: '2 - High', impact: '1 - High', urgency: '', assignee: 'A', group: 'Payments', caller: 'Cara', holdReason: '', ci: '', service: 'Checkout', openedAt: '', updatedAt: '', url: 'https://snow.test/INC9', sla: [{ name: 'Resolution', percentage: 80, stage: 'in_progress', breached: false, tone: 'red' }], journal: [{ at: '2026-11-16 10:00:00', by: 'Cara', field: 'comments', text: 'Click pay, then HTTP 500.' }], transitions: [], readAt: 1 },
  );
  for (const part of ['ITSM ticket: INC9 (https://snow.test/INC9)', 'Priority: 2 - High', 'Service: Checkout', 'SLA: Resolution, 80%', 'Click pay, then HTTP 500.']) assert.ok(d.includes(part), part);
});

test('a lifecycle card checks the edited text for spend ITSELF before its own write runs (defence in depth: the clients refuse it too)', async () => {
  const r = await rig();
  let ran = 0;
  const { card } = await r.actions.propose({ kind: 'route-other', target: { number: 'INC0000001', table: 'incident', sysId: sid(1) }, title: 't', text: '', textLabel: 'Your instruction', run: async () => (ran++, { ok: true, message: 'sent' }) });
  const out = await r.actions.confirm(card!.id, { text: 'Remaining Budget: $41.20' });
  assert.equal(out.ok, false);
  assert.match(out.message, /never puts what it spends/);
  assert.equal(ran, 0, 'its write never ran');
  assert.equal((await r.actions.confirm(card!.id, { text: 'Ask the caller.' })).ok, true);
  assert.equal(ran, 1);
});

test('a Jira that accepts the closing move but does not close the ticket is NOT reported as closed: ServiceNow stays resolved, the card stays for the retry', async () => {
  const r = await withDefect();
  await r.lc.onMerged('PAY-77', PR);
  r.jira.stuck = true;
  const card = r.actions.cardsOf('INC0000001').find((c) => c.kind === 'publish')!;
  const out = await r.actions.confirm(card.id, { choice: 'Solved (Permanently)' });
  assert.equal(out.ok, false);
  assert.match(out.message, /Jira did not confirm it is closed/);
  assert.equal(stateOf(r.row), '6');
  assert.equal(r.links.get('INC0000001')!.report!.jira, undefined, 'not recorded as closed');
  assert.ok(r.actions.get(card.id), 'the card stays');
  // The person closes it in Jira themselves; the retry then confirms it (ServiceNow is not resolved a second time).
  r.jira.status.set('PAY-77', 'Done');
  assert.equal((await r.actions.confirm(card.id, { choice: 'Solved (Permanently)' })).ok, true);
});
