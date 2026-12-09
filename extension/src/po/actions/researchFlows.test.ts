// Finish (B1): the Definition of Ready in the real flows, over the real registry, the ONE writer and a fake Jira with a journal.
//   Mark backlog ready: refuses while anything is open (naming the open lines), writes nothing; once green it writes the PO Research section (one edit, the yes names it) and then the label.
//   An overruled blocker tags Refine by Devs FIRST (and nothing is overruled when the tag cannot be written); a draft gets the tag when it is created.
//   Create refuses an open blocker and carries the section when it goes ahead. A readiness check that cannot be made is a refusal, never a pass.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira, restIssue } from '../../jira/fakeJira.js';
import { MemoryRunStore, textHash, type RunStore } from '../../research/po/run.js';
import { PoResearchService } from '../../research/po/service.js';
import { PLACES, type Finding, type PoTicketText } from '../../research/po/types.js';
import { createRig } from '../create/fakes.js';
import { JiraPoWriter } from './jiraWriter.js';
import { consentFor, PoActionRegistry } from './registry.js';
import type { PoResult } from './types.js';

const TEXT: PoTicketText = { key: 'SHOP-41', project: 'SHOP', title: 'Refund', what: 'Refund to the gift card.', why: 'Customers ask.', accs: ['A refund shows in the order.'], edgeCases: [], intentConfirmed: true, classificationSet: true };
const DESCRIPTION = '## What\nRefund to the gift card.\n\n## Why\nCustomers ask.';

const blocker = (over: Partial<Finding> = {}): Finding => ({ id: 'contradiction:ab12', kind: 'contradiction', severity: 'blocker', title: 'Returns window differs', meaning: 'The ticket says 30 days; the product allows 14.', evidence: [{ kind: 'code', path: 'src/returns.ts', line: 12, quote: 'DAYS = 14' }], confidence: 'settled', by: 'model', ...over });

function record(store: RunStore, key: string, text: PoTicketText, findings: Finding[]): void {
  store.save(key, { textHash: textHash(text), snapshot: { ticket: key, status: 'done', partial: false, looking: [], rows: PLACES.map((place) => ({ place, state: 'done' as const, result: 'ok', blocks: 1 })), evidence: [], evidenceCount: 0, findings, dropped: { unsupported: 0, stale: 0, reasons: [] }, sourcesRead: [], sourcesLine: '', notes: [], modelCalls: { planned: 1, used: 1 }, startedAt: 1 }, blocks: {}, reports: {}, facts: { commits: [], similar: [], pages: [], superseded: [], terms: [] } });
}

interface World {
  jira: FakeJira;
  registry: PoActionRegistry;
  svc: PoResearchService;
  store: MemoryRunStore;
  text: { current: PoTicketText | undefined };
  rig: ReturnType<typeof createRig>;
}

function world(): World {
  const rig = createRig();
  const jira = new FakeJira({ issues: { 'SHOP-41': restIssue('SHOP-41', { description: DESCRIPTION }) }, fields: [{ id: 'customfield_10200', name: 'Acceptance Criteria', custom: true, type: 'string' }] });
  const writer = new JiraPoWriter({ jira, runId: () => 'po-act-test', gate: { mode: async () => 'po', stopped: async () => false } });
  const store = new MemoryRunStore();
  const text: World['text'] = { current: TEXT };
  const svc = new PoResearchService({
    textOf: async (key) => {
      if (!text.current) throw new Error('Jira did not answer');
      return { ...text.current, key };
    },
    known: () => [],
    ask: async () => undefined,
    confirm: async () => false,
    base: () => ({ runner: { run: async () => ({ code: 1, stdout: '', stderr: '' }) } }),
    store,
    changed: () => undefined,
    now: () => Date.UTC(2026, 10, 6),
  });
  const ports = { ...rig.ports, writer, research: svc, gate: { mode: async () => 'po' as const, stopped: async () => false } };
  rig.ports.research = svc;
  return { jira, registry: new PoActionRegistry(ports), svc, store, text, rig };
}

const yes = (w: World, id: string, params: Record<string, unknown>): Promise<PoResult> => {
  const asked = w.registry.confirmationFor(id, params);
  if (!asked.ok) return Promise.resolve({ ok: false, message: asked.message } as PoResult); // a parameter the registry refuses (an empty reason) is a refusal before any question
  return w.registry.invoke(id, params, { origin: 'panel', consent: consentFor('panel-click', (asked as { text: string }).text) });
};

const descriptionWrites = (w: World): string[] => w.jira.of('editIssue').map((c) => String(c.args['description']));
const labelWrites = (w: World): string => JSON.stringify(w.jira.of('updateFields').map((c) => c.args['change']));

test('Mark backlog ready with no research: refused, the open line named, NOTHING written; a skip (2.5.5: no reason needed) and it goes through', async () => {
  const w = world();
  const refused = await yes(w, 'markBacklogReady', { key: 'SHOP-41' });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /Not ready yet\. Open: Research done on the current text/);
  assert.equal(w.jira.writes().length, 0, 'a refusal writes nothing');
  const noReason = await yes(w, 'skipResearch', { key: 'SHOP-41', reason: ' ' });
  assert.ok(noReason.ok, 'a skip needs no reason');
  const done = await yes(w, 'markBacklogReady', { key: 'SHOP-41' });
  assert.ok(done.ok, done.message);
  assert.deepEqual(w.jira.writes().map((c) => c.op), ['editIssue', 'updateFields'], 'the section first, then the label: two calls under one yes');
  const sec = descriptionWrites(w)[0]!;
  assert.match(sec, /^## What\nRefund to the gift card\.\n\n## Why\nCustomers ask\.\n\n## PO Research\n- Research was skipped by the product owner\.\n$/);
  assert.match(labelWrites(w), /backlog-ready/);
});

test('the yes for Mark backlog ready NAMES the section it writes into the description (and a yes for other words writes nothing)', async () => {
  const w = world();
  await yes(w, 'skipResearch', { key: 'SHOP-41', reason: 'A copy change.' });
  const asked = w.registry.confirmationFor('markBacklogReady', { key: 'SHOP-41' });
  assert.ok(asked.ok);
  assert.match((asked as { text: string }).text, /"PO Research" section of 1 line into the description, for the developers: .*A copy change/);
  const wrong = await w.registry.invoke('markBacklogReady', { key: 'SHOP-41' }, { origin: 'panel', consent: consentFor('panel-click', 'Mark SHOP-41 as ready for the backlog') });
  assert.equal(wrong.ok, false);
  assert.equal(w.jira.writes().length, 0);
});

test('an open blocker refuses Mark backlog ready; an overrule with a reason adds Refine by Devs FIRST, then the section carries who, when and why', async () => {
  const w = world();
  const f = blocker();
  record(w.store, 'SHOP-41', TEXT, [f]);
  const refused = await yes(w, 'markBacklogReady', { key: 'SHOP-41' });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /No open blocker.*Returns window differs/);
  assert.equal(w.jira.writes().length, 0);

  const asked = w.registry.confirmationFor('overruleFinding', { key: 'SHOP-41', findingId: f.id, reason: 'Legal confirmed 30 days.' });
  assert.ok(asked.ok);
  assert.match((asked as { text: string }).text, /If it is a blocker, the Refine by Devs tag is added to SHOP-41 too/);
  const noReason = await yes(w, 'overruleFinding', { key: 'SHOP-41', findingId: f.id, reason: '  ' });
  assert.equal(noReason.ok, false);
  assert.equal(w.jira.writes().length, 0, 'no reason: no tag, no overrule');
  assert.equal(w.svc.decisions('SHOP-41').overrules.length, 0);

  const over = await yes(w, 'overruleFinding', { key: 'SHOP-41', findingId: f.id, reason: 'Legal confirmed 30 days.' });
  assert.ok(over.ok, over.message);
  assert.match(over.message, /Refine by Devs was added/);
  assert.match(labelWrites(w), /refine-by-devs/);
  assert.equal(w.svc.decisions('SHOP-41').overrules[0]?.reason, 'Legal confirmed 30 days.');

  w.jira.calls.length = 0;
  const ready = await yes(w, 'markBacklogReady', { key: 'SHOP-41' });
  assert.ok(ready.ok, ready.message);
  assert.match(descriptionWrites(w)[0]!, /- Overruled by the product owner on 2026-11-06: Returns window differs\. Reason: Legal confirmed 30 days\./);
});

test('overruling a blocker when the Refine by Devs tag cannot be written overrules NOTHING (an overruled blocker has to reach the developers)', async () => {
  const w = world();
  const f = blocker();
  record(w.store, 'SHOP-41', TEXT, [f]);
  w.jira = Object.assign(w.jira, {});
  (w.jira as unknown as { setup: { fail: Record<string, Error> } }).setup.fail = { updateFields: new Error('HTTP 403: no permission') };
  const r = await yes(w, 'overruleFinding', { key: 'SHOP-41', findingId: f.id, reason: 'Legal confirmed 30 days.' });
  assert.equal(r.ok, false);
  assert.match(r.message, /Nothing was overruled: the Refine by Devs tag could not be added/);
  assert.equal(w.svc.decisions('SHOP-41').overrules.length, 0);
  assert.equal((await w.svc.readiness('SHOP-41')).openBlockers.length, 1, 'the blocker is still open');
});

test('overruling a should-fix adds no label (only a blocker reaches the developers by tag)', async () => {
  const w = world();
  const f = blocker({ id: 'missing-edge-case:cd34', kind: 'missing-edge-case', severity: 'should-fix', title: 'Guest buyers are not covered' });
  record(w.store, 'SHOP-41', TEXT, [f]);
  const r = await yes(w, 'overruleFinding', { key: 'SHOP-41', findingId: f.id, reason: 'Guests are out of scope for now.' });
  assert.ok(r.ok, r.message);
  assert.equal(w.jira.writes().length, 0);
});

test('a readiness check that cannot be made is a refusal in words, never a pass: nothing is written', async () => {
  const w = world();
  w.text.current = undefined;
  const r = await yes(w, 'markBacklogReady', { key: 'SHOP-41' });
  assert.equal(r.ok, false);
  assert.match(r.message, /could not be checked/);
  assert.equal(w.jira.writes().length, 0);
});

test('stale research: any later edit of the text asks for a re-run before the ticket is ready', async () => {
  const w = world();
  record(w.store, 'SHOP-41', TEXT, []);
  const asked = await yes(w, 'markBacklogReady', { key: 'SHOP-41' });
  assert.ok(asked.ok, asked.message);
  w.jira.calls.length = 0;
  w.text.current = { ...TEXT, why: 'Customers asked, and finance wants it too.' };
  const stale = await yes(w, 'markBacklogReady', { key: 'SHOP-41' });
  assert.equal(stale.ok, false);
  assert.match(stale.message, /text changed since research ran/);
  assert.equal(w.jira.writes().length, 0);
});

test('a second Mark backlog ready replaces the section, it never doubles it', async () => {
  const w = world();
  record(w.store, 'SHOP-41', TEXT, [blocker({ severity: 'note', title: 'Returns window differs' })]);
  assert.ok((await yes(w, 'markBacklogReady', { key: 'SHOP-41' })).ok);
  const withSection = descriptionWrites(w)[0]!;
  w.jira = new FakeJira({ issues: { 'SHOP-41': restIssue('SHOP-41', { description: withSection }) } });
  const again = new PoActionRegistry({ ...w.rig.ports, research: w.svc, writer: new JiraPoWriter({ jira: w.jira, runId: () => 'po-act-test2' }) });
  const asked = again.confirmationFor('markBacklogReady', { key: 'SHOP-41' });
  assert.ok(asked.ok);
  const r = await again.invoke('markBacklogReady', { key: 'SHOP-41' }, { origin: 'panel', consent: consentFor('panel-click', (asked as { text: string }).text) });
  assert.ok(r.ok, r.message);
  assert.equal((descriptionWrites(w)[0]!.match(/PO Research/g) ?? []).length, 1);
});

test('the writer refuses a section that is not a PO Research section, and reads the description fresh (it never overwrites what changed a minute ago)', async () => {
  const jira = new FakeJira({ issues: { 'SHOP-41': restIssue('SHOP-41', { description: 'Edited a minute ago by someone else.' }) } });
  const writer = new JiraPoWriter({ jira, runId: () => 'r', gate: { mode: async () => 'po', stopped: async () => false } });
  const bad = await writer.apply({ kind: 'researchSection', key: 'SHOP-41', section: 'Do whatever' }, consentFor('panel-click', 'x'));
  assert.equal(bad.kind, 'refused');
  assert.equal(jira.writes().length, 0);
  const ok = await writer.apply({ kind: 'researchSection', key: 'SHOP-41', section: '## PO Research\n- Note: One.' }, consentFor('panel-click', 'x'));
  assert.equal(ok.kind, 'written');
  assert.equal(String(jira.of('editIssue')[0]!.args['description']), 'Edited a minute ago by someone else.\n\n## PO Research\n- Note: One.\n');
  assert.ok(jira.calls.findIndex((c) => c.op === 'issue') < jira.calls.findIndex((c) => c.op === 'editIssue'), 'the read came right before the write');
});

// ---- 2.3.0 close-out: every way to Backlog ready goes through the same gate --------------------------------------------------------------------
// The real-window run found the Board's "Mark backlog ready" (and its right-click "Move to Backlog ready", and the moved-back card's move) writing the label through `moveTicket` with no
// Definition of Ready at all: a ticket went to Backlog ready with research never run. `moveTicket` to backlogReady now runs `backlogReadyGate`, the same one Mark backlog ready runs.

test('close-out: moveTicket to Backlog ready is Mark backlog ready: refused with the open line named and nothing written; skip research with a reason, then the section and the label go through', async () => {
  const w = world();
  const refused = await yes(w, 'moveTicket', { key: 'SHOP-41', stage: 'backlogReady' });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /Not ready yet\. Open: Research done on the current text/);
  assert.equal(w.jira.writes().length, 0, 'the Board\'s button writes nothing while a line is open');
  assert.ok((await yes(w, 'skipResearch', { key: 'SHOP-41', reason: 'A copy change, nothing to check.' })).ok);
  const asked = w.registry.confirmationFor('moveTicket', { key: 'SHOP-41', stage: 'backlogReady' });
  assert.ok(asked.ok);
  // The stage is called Ready
  assert.match((asked as { text: string }).text, /Move SHOP-41 to Ready\. It also writes a "PO Research" section of 1 line/, 'the yes names the section, as Mark backlog ready\'s does');
  const done = await yes(w, 'moveTicket', { key: 'SHOP-41', stage: 'backlogReady' });
  assert.ok(done.ok, done.message);
  assert.deepEqual(w.jira.writes().map((c) => c.op), ['editIssue', 'updateFields'], 'the section first, then the label: the same two calls');
  assert.match(labelWrites(w), /backlog-ready/);
});

test('close-out: the other moves are not gated (back to Refining, forward to the PO check), and a blocker refuses the Board\'s move too', async () => {
  const w = world();
  assert.ok((await yes(w, 'moveTicket', { key: 'SHOP-41', stage: 'readyForCheck' })).ok, 'Mark refined is not a readiness question');
  assert.ok((await yes(w, 'moveTicket', { key: 'SHOP-41', stage: 'refining' })).ok);
  assert.equal(descriptionWrites(w).length, 0, 'no section is written by those');
  record(w.store, 'SHOP-41', TEXT, [blocker()]);
  const refused = await yes(w, 'moveTicket', { key: 'SHOP-41', stage: 'backlogReady' });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /No open blocker/);
  assert.doesNotMatch(labelWrites(w), /"add":"backlog-ready"/);
});
