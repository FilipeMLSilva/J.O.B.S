// Finish (B1): Create over the real registry and the ONE writer. Create may go on with open should-fix and notes but never with an open blocker; when it goes ahead the new
// ticket's description carries the PO Research section, and an overruled blocker puts the Refine by Devs label on the new ticket. The yes names the section.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira } from '../../jira/fakeJira.js';
import { MemoryRunStore, textHash } from '../../research/po/run.js';
import { PoResearchService } from '../../research/po/service.js';
import { PLACES, type Finding, type PoTicketText } from '../../research/po/types.js';
import { createRig } from '../create/fakes.js';
import { JiraPoWriter } from './jiraWriter.js';
import { consentFor, PoActionRegistry } from './registry.js';
import type { PoResult } from './types.js';

const FIELDS = [{ id: 'customfield_10200', name: 'Acceptance Criteria', custom: true, type: 'string' }];
const f = (over: Partial<Finding>): Finding => ({ id: 'contradiction:ab12', kind: 'contradiction', severity: 'blocker', title: 'Returns window differs', meaning: 'The ticket says 30 days.', evidence: [{ kind: 'code', path: 'src/returns.ts', line: 12, quote: 'DAYS = 14' }], confidence: 'settled', by: 'model', ...over });

async function world() {
  const rig = createRig();
  const jira = new FakeJira({ fields: FIELDS, createdKey: 'SHOP-300' });
  const writer = new JiraPoWriter({ jira, runId: () => 'po-act-test', gate: { mode: async () => 'po', stopped: async () => false } });
  const store = new MemoryRunStore();
  const svc = new PoResearchService({
    textOf: async (key): Promise<PoTicketText> => ({ key, project: 'SHOP', title: 't', what: 'w', why: 'y', accs: [], edgeCases: [], intentConfirmed: true, classificationSet: true }),
    known: () => [],
    ask: async () => undefined,
    confirm: async () => false,
    base: () => ({ runner: { run: async () => ({ code: 1, stdout: '', stderr: '' }) } }),
    store,
    changed: () => undefined,
    now: () => Date.UTC(2026, 10, 6),
  });
  rig.ports.research = svc;
  const registry = new PoActionRegistry({ ...rig.ports, writer, research: svc, gate: { mode: async () => 'po' as const, stopped: async () => false } });
  const r = await rig.batches.start({ text: ['Checkout button does nothing on Safari 17', 'Discount code accepted twice'].join('\n'), label: 'QA report' });
  assert.ok(r.ok, r.message);
  rig.batches.setType('Batch #1', 'Defect');
  const ids = rig.store.itemsOf('Batch #1').map((t) => t.id);
  for (const fld of ['where', 'steps', 'expected', 'actual']) assert.ok(rig.batches.answer('Batch #1', fld, `${fld} text`, ids).ok);
  const record = (id: string, findings: Finding[]): void => {
    const text: PoTicketText = { key: id, project: 'SHOP', title: 't', what: 'w', why: 'y', accs: [], edgeCases: [], intentConfirmed: true, classificationSet: true };
    store.save(id, { textHash: textHash(text), snapshot: { ticket: id, status: 'done', partial: false, looking: [], rows: PLACES.map((place) => ({ place, state: 'done' as const, result: 'ok', blocks: 1 })), evidence: [], evidenceCount: 0, findings, dropped: { unsupported: 0, stale: 0, reasons: [] }, sourcesRead: [], sourcesLine: '', notes: [], modelCalls: { planned: 1, used: 1 }, startedAt: 1 }, blocks: {}, reports: {}, facts: { commits: [], similar: [], pages: [], superseded: [], terms: [] } });
  };
  return { rig, jira, registry, svc, ids, record };
}

const yes = (registry: PoActionRegistry, id: string, params: Record<string, unknown>): Promise<PoResult> => {
  const asked = registry.confirmationFor(id, params);
  assert.ok(asked.ok);
  return registry.invoke(id, params, { origin: 'panel', consent: consentFor('panel-click', (asked as { text: string }).text) });
};

test('Create with an open blocker: left alone, said in words, nothing is created; the other way: a note or a should-fix lets it through with the section in the description', async () => {
  const w = await world();
  w.record(w.ids[0]!, [f({})]);
  const blocked = await yes(w.registry, 'createDraft', { draftId: w.ids[0]! });
  assert.equal(blocked.ok, false, blocked.message);
  assert.match(blocked.message, /Not created: 1 blocker .*Returns window differs/);
  assert.equal(w.jira.of('create').length, 0);

  w.record(w.ids[1]!, [f({ id: 'scope:1', kind: 'scope', severity: 'should-fix', title: 'The payments team owns the refund contract' })]);
  const asked = w.registry.confirmationFor('createDraft', { draftId: w.ids[1]! });
  assert.ok(asked.ok);
  assert.match((asked as { text: string }).text, /"PO Research" section of 1 line into the description, for the developers: .*payments team/);
  const ok = await yes(w.registry, 'createDraft', { draftId: w.ids[1]! });
  assert.ok(ok.ok, ok.message);
  const made = w.jira.of('create')[0]!.args as { description?: string; fields?: Record<string, string> };
  const body = JSON.stringify(made);
  assert.match(body, /## PO Research/);
  assert.match(body, /To settle: The payments team owns the refund contract/);
});

test('an overruled blocker on a DRAFT: no Jira tag (it is not in Jira yet), and the new ticket carries Refine by Devs when it is created', async () => {
  const w = await world();
  const id = w.ids[0]!;
  w.record(id, [f({})]);
  const r = await yes(w.registry, 'overruleFinding', { key: id, findingId: 'contradiction:ab12', reason: 'Agreed with legal.' });
  assert.ok(r.ok, r.message);
  assert.match(r.message, /Refine by Devs is added when the ticket is created/);
  assert.equal(w.jira.writes().length, 0, 'nothing in Jira yet');
  const made = await yes(w.registry, 'createDraft', { draftId: id });
  assert.ok(made.ok, made.message);
  const call = JSON.stringify(w.jira.of('create')[0]!.args);
  assert.match(call, /refine-by-devs/);
  assert.match(call, /Overruled by the product owner on 2026-11-06: Returns window differs\. Reason: Agreed with legal\./);
});

// ---- research in the batch and in Propose (B2) --------------------------------------------------------------------------------------------------------------------------------------

import { promptFor, proposeSection } from '../create/propose.js';

test('Create "Propose" reads the research: with a digest the edge-case and priority prompts carry it fenced as DATA and no longer say "from What and Why alone"; without one they say so', () => {
  const w = blankFor();
  const withR = promptFor(w, 'edgeCases', { priorities: ['High', 'Low'] }, 'Research on Ticket #1: - blocker contradiction: Returns are 14 days. The ticket says 30.')!;
  assert.match(withR, /<<<RESEARCH\n.*Returns are 14 days/s);
  assert.match(withR, /from the WHAT, the WHY and the RESEARCH below/);
  assert.doesNotMatch(withR, /from the WHAT and WHY ALONE/);
  const without = promptFor(w, 'edgeCases', { priorities: [] })!;
  assert.match(without, /from the WHAT and WHY ALONE/);
  assert.doesNotMatch(without, /RESEARCH/);
  const prio = promptFor(w, 'classification', { priorities: ['High', 'Low'] }, 'Research on Ticket #1: x')!;
  assert.match(prio, /impact, how many customers, incidents: say which finding drove it/);
});

function blankFor() {
  return { id: 'Ticket #1', project: 'SHOP', title: 't', what: 'Refund to the gift card.', why: 'Customers ask.', edgeCases: [], accs: [], classification: { labels: [], components: [] } } as never;
}

test('a proposal made with research says so, and one made without says "nothing was researched" (the message is honest about its inputs)', async () => {
  const w = await world();
  const id = w.ids[0]!;
  const model = { ask: async () => '{"edgeCases":[{"text":"A guest buyer has no account","leaning":"inconclusive"}]}' };
  const base = { writer: w.rig.store, model, lists: async () => ({ priorities: [], epics: [], labels: [], components: [], problems: [] }) };
  const plain = await proposeSection(base as never, id, 'edgeCases');
  const researched = await proposeSection({ ...base, research: () => 'Research on x: - note: y' } as never, id, 'edgeCases');
  assert.ok(plain.ok && researched.ok, `${plain.message} / ${researched.message}`);
  assert.match(plain.message, /nothing was researched/);
  assert.match(researched.message, /from What, Why and the research/);
});

test('researchBatch: the confirmation states the runs and the model requests BEFORE anything starts; one run per open ticket, silent; a second call starts nothing twice and lists what applies to several', async () => {
  const w = await world();
  const calls: string[] = [];
  const have = new Set<string>();
  w.rig.ports.research = {
    start: async (key, o) => (calls.push(`${key}${o?.silent ? ' silent' : ''}`), have.add(key), { started: true, message: 'ok' }),
    answerNow: async () => '',
    stop: async () => '',
    summary: (key) => (have.has(key) ? `Research on ${key}: done` : undefined),
    groups: () => (have.size > 1 ? [{ kind: 'scope', severity: 'note', title: 'The payments team owns refunds', keys: [...have], findingIds: {} }] : []),
  };
  const registry = new PoActionRegistry({ ...w.rig.ports, writer: new JiraPoWriter({ jira: w.jira }), research: w.rig.ports.research, gate: { mode: async () => 'po' as const, stopped: async () => false } });
  const asked = registry.confirmationFor('researchBatch', { batchId: 'Batch #1' });
  assert.ok(asked.ok);
  assert.match((asked as { text: string }).text, /2 runs, one per ticket, 2 model requests at most \(4 if an answer needs repairing\)\. Read only: nothing is written to Jira/);
  assert.deepEqual(calls, [], 'nothing started by asking');
  const go = await registry.invoke('researchBatch', { batchId: 'Batch #1' }, { origin: 'tool', consent: consentFor('tool-confirmation', (asked as { text: string }).text) });
  assert.ok(go.ok, go.message);
  assert.deepEqual(calls, w.ids.map((id) => `${id} silent`), 'one run per ticket');
  assert.match(go.message, /2 of 2 research runs started for Batch #1, one per ticket/);
  const again = await registry.invoke('researchBatch', { batchId: 'Batch #1' }, { origin: 'tool', consent: consentFor('tool-confirmation', (registry.confirmationFor('researchBatch', { batchId: 'Batch #1' }) as { text: string }).text) });
  assert.equal(calls.length, 2, 'a ticket that has a run is not started again');
  assert.match(again.message, /0 of 0 research runs started.*2 already had one.*The payments team owns refunds \(applies to 2\)/);
});

test('the digest and the groups come from verified findings only: an overruled finding is left out; a finding on one ticket is not "applies to N"', async () => {
  const w = await world();
  const [a, b] = w.ids as [string, string];
  w.record(a, [f({ id: 'scope:1', kind: 'scope', severity: 'note', title: 'The payments team owns refunds' }), f({ id: 'x:1', kind: 'unknown-term', severity: 'note', title: 'Berth Tier is nowhere' })]);
  w.record(b, [f({ id: 'scope:2', kind: 'scope', severity: 'note', title: 'The Payments team owns refunds.' })]);
  assert.deepEqual(w.svc.groups([a, b]).map((g) => [g.title, g.keys.length]), [['The payments team owns refunds', 2]]);
  assert.match(w.svc.digest(a)!, /Berth Tier is nowhere/);
  await w.svc.overrule(a, 'x:1', 'It is a product name from marketing.', 'Pat');
  assert.doesNotMatch(w.svc.digest(a)!, /Berth Tier/);
  assert.equal(w.svc.digest('Ticket #99'), undefined, 'not researched: no digest, so Propose says so');
});
