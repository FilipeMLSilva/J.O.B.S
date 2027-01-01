// ONE overrule for a group of batch tickets. The batch view shows a finding that "applies to N"; `overruleGroup` overrules it on all N with one written reason,
// recorded PER TICKET in the same decision record a single overrule writes to, with the same rules: a reason is required, one yes names the tickets, an overruled blocker tags
// Refine by Devs on each ticket first (and a ticket whose tag cannot be written is not overruled), and nothing is overruled that does not apply.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira, restIssue } from '../../jira/fakeJira.js';
import { MemoryRunStore, textHash, type RunStore } from '../../research/po/run.js';
import { PoResearchService } from '../../research/po/service.js';
import { PLACES, type Finding, type PoTicketText } from '../../research/po/types.js';
import { createRig } from '../create/fakes.js';
import { JiraPoWriter } from './jiraWriter.js';
import { consentFor, PoActionRegistry } from './registry.js';
import type { BatchDraft, PoResult } from './types.js';

const textOf = (key: string): PoTicketText => ({ key, project: 'SHOP', title: 'Refund', what: 'Refund to the gift card.', why: 'Customers ask.', accs: ['A refund shows in the order.'], edgeCases: [], intentConfirmed: true, classificationSet: true });
const finding = (over: Partial<Finding> = {}): Finding => ({ id: 'contradiction:ab12', kind: 'contradiction', severity: 'blocker', title: 'Returns window differs', meaning: 'The ticket says 30 days; the product allows 14.', evidence: [{ kind: 'code', path: 'src/returns.ts', line: 12, quote: 'DAYS = 14' }], confidence: 'settled', by: 'model', ...over });

function record(store: RunStore, key: string, findings: Finding[]): void {
  store.save(key, { textHash: textHash(textOf(key)), snapshot: { ticket: key, status: 'done', partial: false, looking: [], rows: PLACES.map((place) => ({ place, state: 'done' as const, result: 'ok', blocks: 1 })), evidence: [], evidenceCount: 0, findings, dropped: { unsupported: 0, stale: 0, reasons: [] }, sourcesRead: [], sourcesLine: '', notes: [], modelCalls: { planned: 1, used: 1 }, startedAt: 1 }, blocks: {}, reports: {}, facts: { commits: [], similar: [], pages: [], superseded: [], terms: [] } });
}

const draft = (id: string): BatchDraft => ({ id, batchId: 'Batch #1', project: 'SHOP', summary: id, description: '', status: 'ready', updatedAt: 1 });

function world(findingsByKey: Record<string, Finding[]>) {
  const rig = createRig();
  const jira = new FakeJira({ issues: Object.fromEntries(Object.keys(findingsByKey).map((k) => [k, restIssue(k, { description: 'x' })])) });
  const writer = new JiraPoWriter({ jira, runId: () => 'po-act-test', gate: { mode: async () => 'po', stopped: async () => false } });
  const store = new MemoryRunStore();
  for (const [k, f] of Object.entries(findingsByKey)) record(store, k, f);
  const svc = new PoResearchService({ textOf: async (key) => textOf(key), known: () => [], ask: async () => undefined, confirm: async () => false, base: () => ({ runner: { run: async () => ({ code: 1, stdout: '', stderr: '' }) } }), store, changed: () => undefined, now: () => Date.UTC(2026, 10, 6) });
  const drafts = { ...rig.ports.drafts, items: () => Object.keys(findingsByKey).map(draft) } as unknown as typeof rig.ports.drafts;
  const registry = new PoActionRegistry({ ...rig.ports, drafts, writer, research: svc, gate: { mode: async () => 'po' as const, stopped: async () => false } });
  return { jira, svc, registry };
}

type W = ReturnType<typeof world>;
const yes = (w: W, id: string, params: Record<string, unknown>): Promise<PoResult> => {
  const asked = w.registry.confirmationFor(id, params);
  if (!asked.ok) return Promise.resolve({ ok: false, message: asked.message } as PoResult);
  return w.registry.invoke(id, params, { origin: 'panel', consent: consentFor('panel-click', (asked as { text: string }).text) });
};
const P = { batchId: 'Batch #1', group: 'Returns window differs', reason: 'Legal confirmed 30 days for every refund.' };

test('one overrule covers the group: the reason is recorded on EACH ticket in the existing decision record, with the finding of that ticket', async () => {
  const w = world({ 'SHOP-41': [finding()], 'SHOP-42': [finding({ id: 'contradiction:cd34' })], 'SHOP-43': [finding({ id: 'scope:ef56', kind: 'scope', severity: 'note', title: 'Something else' })] });
  const r = await yes(w, 'overruleGroup', P);
  assert.ok(r.ok, r.message);
  assert.match(r.message, /on 2 of 2 tickets \(SHOP-41, SHOP-42\)/);
  assert.deepEqual(w.svc.decisions('SHOP-41').overrules.map((o) => [o.findingId, o.reason]), [['contradiction:ab12', P.reason]]);
  assert.deepEqual(w.svc.decisions('SHOP-42').overrules.map((o) => [o.findingId, o.reason]), [['contradiction:cd34', P.reason]], "each ticket's own finding id");
  assert.equal(w.svc.decisions('SHOP-43').overrules.length, 0, 'a ticket the finding does not apply to is untouched');
  assert.equal(w.svc.hasOverruledBlocker('SHOP-41') && w.svc.hasOverruledBlocker('SHOP-42'), true);
});

test('a blocker in the group tags Refine by Devs on EACH ticket (one yes, per-ticket writes), and the yes names the tickets and the tag', async () => {
  const w = world({ 'SHOP-41': [finding()], 'SHOP-42': [finding()] });
  const asked = w.registry.confirmationFor('overruleGroup', P);
  assert.ok(asked.ok);
  assert.match((asked as { text: string }).text, /2 tickets \(SHOP-41, SHOP-42\).*Refine by Devs tag is added to each ticket too/);
  assert.ok((await yes(w, 'overruleGroup', P)).ok);
  const tagged = w.jira.of('updateFields').map((c) => c.args['key']);
  assert.deepEqual(tagged, ['SHOP-41', 'SHOP-42']);
});

test('no reason: nothing is overruled and nothing is written; the old per-ticket overrule still works', async () => {
  const w = world({ 'SHOP-41': [finding()], 'SHOP-42': [finding()] });
  const none = await yes(w, 'overruleGroup', { ...P, reason: '  ' });
  assert.equal(none.ok, false);
  assert.equal(w.jira.writes().length, 0);
  assert.equal(w.svc.decisions('SHOP-41').overrules.length + w.svc.decisions('SHOP-42').overrules.length, 0);
  const one = await yes(w, 'overruleFinding', { key: 'SHOP-41', findingId: 'contradiction:ab12', reason: 'Legal confirmed.' });
  assert.ok(one.ok, one.message);
  assert.equal(w.svc.decisions('SHOP-42').overrules.length, 0, 'the single overrule stays single');
});

test('a ticket whose Refine by Devs tag cannot be written is not overruled, the others are, and the answer says which', async () => {
  const w = world({ 'SHOP-41': [finding()], 'SHOP-42': [finding()] });
  const real = w.jira.updateFields!.bind(w.jira);
  w.jira.updateFields = async (key, change, write) => {
    if (key === 'SHOP-41') throw new Error('HTTP 403 FORBIDDEN');
    return real(key, change, write);
  };
  const r = await yes(w, 'overruleGroup', P);
  assert.ok(r.ok, r.message);
  assert.match(r.message, /on 1 of 2 tickets \(SHOP-42\)/);
  assert.match(r.message, /Not overruled: SHOP-41/);
  assert.equal(w.svc.decisions('SHOP-41').overrules.length, 0);
  assert.equal(w.svc.decisions('SHOP-42').overrules.length, 1);
});

test('a group that does not exist is refused', async () => {
  const w = world({ 'SHOP-41': [finding()], 'SHOP-42': [finding()] });
  const r = await w.registry.invoke('overruleGroup', { ...P, group: 'No such finding' }, { origin: 'panel', consent: consentFor('panel-click', 'Overrule the research finding "No such finding" on every ticket of Batch #1 it applies to, with your reason: "' + P.reason + '". The reason is recorded on each ticket and the developers see it. If it is a blocker, the Refine by Devs tag is added to each ticket too') });
  assert.equal(r.ok, false);
  assert.equal(w.jira.writes().length, 0);
});

test('the question says what was found, never its id; it says the tag is added only when it is; one full stop after the reason', () => {
  const w = world({ 'SHOP-41': [finding()], 'SHOP-43': [finding({ id: 'scope:ef56', kind: 'scope', severity: 'note', title: 'Something else' })] });
  const text = (key: string, findingId: string): string => {
    const a = w.registry.confirmationFor('overruleFinding', { key, findingId, reason: 'Legal confirmed.' });
    assert.ok(a.ok);
    return (a as { text: string }).text;
  };
  const blocker = text('SHOP-41', 'contradiction:ab12');
  assert.match(blocker, /"Returns window differs" on SHOP-41, with your reason: "Legal confirmed"\. The developers see the reason\. It is a blocker, so the Refine by Devs tag is added to SHOP-41 too/);
  assert.doesNotMatch(blocker, /contradiction:|\."\./);
  const note = text('SHOP-43', 'scope:ef56');
  assert.match(note, /"Something else" on SHOP-43/);
  assert.doesNotMatch(note, /Refine by Devs|scope:/);
});
