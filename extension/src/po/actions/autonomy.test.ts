// Finish (B3): the six PO switches do what they say, only with their own switch on, never with Stop all, always in the log; and what is never automated is refused for EVERY switch, at
// the registry (origin `autonomy` may call createDraft only) and at the ONE writer (a standing consent covers a link and a create, nothing else). Both ways each.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira } from '../../jira/fakeJira.js';
import { AutonomyLog, applyExactMatches, createWhenConfirmed, exactMatchesFor, fits, settleSweep, type LoggedAct } from '../../research/po/autonomyActs.js';
import { mayAutomate, NEVER_AUTOMATED, PO_SWITCHES, type AutonomyState, type PoSwitchId } from '../../research/po/poAutonomy.js';
import { definitionOfReady } from '../../research/po/readiness.js';
import type { PoTicketText } from '../../research/po/types.js';
import { createRig } from '../create/fakes.js';
import { AutonomyRunner } from './autonomyRunner.js';
import { JiraPoWriter } from './jiraWriter.js';
import { consentFor, PoActionRegistry } from './registry.js';
import { AUTONOMY_ACTIONS, AUTONOMY_OPS, PO_ACTION_IDS, type PoWriteOp } from './types.js';
import { PO_ACTIONS } from './actions.js';

const state = (on: Partial<Record<PoSwitchId, boolean>> = {}, stopped = false): AutonomyState => ({ get: (id) => on[id], stopped: () => stopped });
const ALL_ON = Object.fromEntries(PO_SWITCHES.map((s) => [s, true])) as Record<PoSwitchId, boolean>;
const memLog = (): { log: AutonomyLog; rows: () => LoggedAct[] } => {
  let rows: LoggedAct[] = [];
  return { log: new AutonomyLog({ read: () => rows, write: (v) => void (rows = v) }), rows: () => rows };
};
const LISTS = { epics: [{ key: 'SHOP-3', summary: 'Guest checkout' }, { key: 'SHOP-9', summary: 'Gift cards' }], labels: ['basket', 'returns'], components: ['Checkout', 'Payments'] };

// ---- the defaults and the count ---------------------------------------------------------------------------------------------------------------------

test('defaults: Sync and Research first on, the other four off; Stop all turns every one off', () => {
  const s = state();
  assert.deepEqual(PO_SWITCHES.filter((id) => mayAutomate(id, s).ok), ['sync', 'researchFirst']);
  assert.deepEqual(PO_SWITCHES.filter((id) => mayAutomate(id, state(ALL_ON, true)).ok), [], 'Stop all stops PO autonomous work too');
});

// ---- Exact matches ------------------------------------------------------------------------------------------------------------------------------------

const draft = (over: Record<string, unknown> = {}) => ({ id: 'Ticket #1', project: 'SHOP', title: 'Keep a guest basket', what: 'Guests keep their basket for 7 days at checkout.', why: 'Orders are lost.', status: 'drafting', intentConfirmed: true, classification: { labels: [] as string[], components: [] as string[] }, ...over });

test('exactly one existing epic, label or component that fits is applied; two that fit, or none, apply nothing; a name with only short words never fits', () => {
  const d = draft();
  assert.deepEqual(exactMatchesFor(d, LISTS), { epic: LISTS.epics[0], labels: ['basket'], components: ['Checkout'] });
  assert.deepEqual(exactMatchesFor(d, { ...LISTS, labels: ['basket', 'guest'] }).labels, [], 'two labels fit: not exactly one');
  assert.deepEqual(exactMatchesFor(d, { epics: [], labels: ['cart'], components: [] }), { labels: [], components: [] });
  assert.equal(fits('UI', new Set(['ui'])), false);
  assert.deepEqual(exactMatchesFor(draft({ classification: { epic: { key: 'SHOP-9' }, labels: ['returns'], components: ['Payments'] } }), LISTS), { labels: [], components: [] }, 'the person\'s own choice is never replaced');
});

test('Exact matches: applied through the draft\'s model door only with its switch on, logged with the switch and undoable; off, Stop all, an unconfirmed draft and an Epic apply nothing', async () => {
  const applied: unknown[] = [];
  const mk = (s: AutonomyState, d = draft()) => {
    const l = memLog();
    return { l, run: () => applyExactMatches({ state: s, draft: () => d, lists: async () => LISTS, apply: (_id, m) => void applied.push(m), log: l.log.record.bind(l.log), now: () => 5 }, d.id) };
  };
  const on = mk(state({ exactMatches: true }));
  assert.equal((await on.run()).applied, true);
  assert.equal(applied.length, 1);
  assert.deepEqual(on.l.rows().map((r) => [r.switch, r.key, r.undoable, r.state]), [['exactMatches', 'Ticket #1', true, 'done']]);
  assert.match(on.l.rows()[0]!.what, /applied epic SHOP-3, label basket, component Checkout/);
  for (const [name, m] of [['off', mk(state())], ['stop all', mk(state(ALL_ON, true))], ['unconfirmed', mk(state({ exactMatches: true }), draft({ intentConfirmed: false }))], ['epic', mk(state({ exactMatches: true }), draft({ issueType: 'Epic' }))]] as const) {
    assert.equal((await m.run()).applied, false, name);
    assert.equal(m.l.rows().length, 0, `${name}: nothing logged, nothing applied`);
  }
  assert.equal(applied.length, 1);
});

test('Exact matches on the REAL draft store: only into empty fields, marked as applied, and the undo takes back exactly what the switch put there (not what the person set after)', () => {
  const rig = createRig();
  const d = rig.service.start('SHOP');
  rig.store.applyModel(d.id, { type: 'model-applied-match', epic: { key: 'SHOP-3', summary: 'Guest checkout' }, labels: ['basket'], components: ['Checkout'] });
  const a = rig.store.get(d.id)!;
  assert.deepEqual([a.classification.epic?.key, a.classification.labels, a.classification.components], ['SHOP-3', ['basket'], ['Checkout']]);
  assert.deepEqual(a.autoMatch, { epic: 'SHOP-3', labels: ['basket'], components: ['Checkout'] });
  rig.store.applyModel(d.id, { type: 'model-applied-match', epic: { key: 'SHOP-9' }, labels: ['returns'] });
  assert.equal(rig.store.get(d.id)!.classification.epic?.key, 'SHOP-3', 'a field that is not empty is not overwritten');
  rig.store.applyPerson(d.id, { type: 'person-set-labels', labels: ['returns'] });
  assert.deepEqual(rig.store.get(d.id)!.autoMatch?.labels, [], 'a label the person set is theirs, not the switch\'s');
  rig.store.applyPerson(d.id, { type: 'person-undid-match' });
  const b = rig.store.get(d.id)!;
  assert.deepEqual([b.classification.epic, b.classification.labels, b.classification.components, b.autoMatch], [undefined, ['returns'], [], undefined]);
});

test('the undo is offered only before the write: a created draft cannot be undone, and an act is undone once', () => {
  const rig = createRig();
  const d = rig.service.start('SHOP');
  rig.store.applyModel(d.id, { type: 'model-applied-match', labels: ['basket'] });
  const l = memLog();
  const entry = l.log.record({ at: 1, switch: 'exactMatches', key: d.id, what: 'applied label basket', undoable: true });
  const runner = new AutonomyRunner({ state: state(ALL_ON), log: l.log, drafts: rig.store, lists: async () => LISTS, decisions: { open: () => [], resolve: () => true }, readiness: async () => definitionOfReady({ text: { key: d.id, project: 'SHOP', title: '', what: '', why: '', accs: [], edgeCases: [] } as PoTicketText, overrules: [] }), registry: new PoActionRegistry(rig.ports), fresh: async () => ({ description: '', labels: [], components: [] }), changeBefore: async () => undefined, lifecycleLabels: () => [], now: () => 2 });
  const ok = runner.undo(entry.id);
  assert.ok(ok.ok, ok.message);
  assert.deepEqual(rig.store.get(d.id)!.classification.labels, []);
  assert.equal(l.rows()[0]!.state, 'undone');
  assert.equal(runner.undo(entry.id).ok, false, 'twice is refused');
  rig.store.applyModel(d.id, { type: 'model-applied-match', labels: ['basket'] });
  const second = l.log.record({ at: 3, switch: 'exactMatches', key: d.id, what: 'applied label basket', undoable: true });
  rig.store.markCreated(d.id, 'SHOP-300');
  const late = runner.undo(second.id);
  assert.equal(late.ok, false);
  assert.match(late.message, /ticket was written/);
});

// ---- Settle -------------------------------------------------------------------------------------------------------------------------------------------

test('Settle: a decision is cleared ONLY after a fresh read says the ticket holds the answer; a read that fails, a ticket that still differs, a switch that is off or Stop all clear nothing', async () => {
  const resolved: string[] = [];
  const base = { decisions: () => [{ id: 'po-classify:SHOP-41:epic', key: 'SHOP-41', kind: 'po-classify' }, { id: 'po-classify:SHOP-42:labels', key: 'SHOP-42', kind: 'po-classify' }, { id: 'po-change:SHOP-43:c1', key: 'SHOP-43', kind: 'po-change' }, { id: 'po-gap:Ticket #1:g1', key: 'Ticket #1', kind: 'po-gap' }], changeBefore: async () => 'old text', resolve: (id: string) => (resolved.push(id), true), now: () => 9 };
  const reads: string[] = [];
  const fresh = async (key: string) => {
    reads.push(key);
    if (key === 'SHOP-42') throw new Error('Jira did not answer');
    return key === 'SHOP-41' ? { description: '', labels: [], components: [], epic: 'SHOP-3' } : { description: 'old text', labels: [], components: [] };
  };
  const l = memLog();
  const out = await settleSweep({ ...base, state: state({ settle: true }), fresh, log: l.log.record.bind(l.log) });
  assert.deepEqual(out.sort(), ['SHOP-41', 'SHOP-43']);
  assert.deepEqual(resolved.sort(), ['po-change:SHOP-43:c1', 'po-classify:SHOP-41:epic']);
  assert.ok(!reads.includes('Ticket #1'), 'a draft\'s gap is local: no Jira read for it');
  assert.ok(l.rows().every((r) => r.switch === 'settle'));
  resolved.length = 0;
  l.rows().length = 0;
  const still = await settleSweep({ ...base, state: state({ settle: true }), fresh: async () => ({ description: 'someone edited it again', labels: [], components: [] }), log: l.log.record.bind(l.log) });
  assert.deepEqual(still, [], 'a change that is not reverted stays');
  for (const s of [state(), state(ALL_ON, true)]) {
    reads.length = 0;
    assert.deepEqual(await settleSweep({ ...base, state: s, fresh, log: l.log.record.bind(l.log) }), []);
    assert.equal(reads.length, 0, 'off: not even a read');
  }
  assert.deepEqual(resolved, []);
});

// ---- Create when confirmed -------------------------------------------------------------------------------------------------------------------------------------------

const cw = (over: Record<string, unknown> = {}, s: AutonomyState = state({ createWhenConfirmed: true })) => {
  const l = memLog();
  const created: string[] = [];
  const d = { ...draft(), ready: true, batch: false, labels: ['basket'], components: ['Checkout'], ...over };
  const ready = (blockers: number) => ({ ready: blockers === 0, lines: [], openBlockers: Array.from({ length: blockers }, () => ({ title: 'x' })) }) as never;
  return {
    l,
    created,
    run: (o: { open?: number; blockers?: number } = {}) =>
      createWhenConfirmed({ state: s, draft: () => d as never, openDecisions: () => o.open ?? 0, readiness: async () => ready(o.blockers ?? 0), lists: async () => ({ labels: ['basket'], components: ['Checkout'] }), lifecycleLabels: () => ['refine-by-devs'], create: async (id) => (created.push(id), { ok: true, message: 'ok' }), log: l.log.record.bind(l.log), now: () => 1 }, d.id),
  };
};

test('Create when confirmed: creates ONLY when every decision is answered, the template is complete and confirmed and Research has no open blocker; each missing piece refuses in words', async () => {
  const w = cw();
  assert.deepEqual(await w.run(), { created: true });
  assert.deepEqual(w.created, ['Ticket #1']);
  assert.deepEqual(w.l.rows().map((r) => r.switch), ['createWhenConfirmed']);
  for (const [name, c, o, why] of [['a decision is open', cw(), { open: 1 }, /decision/], ['an open blocker', cw(), { blockers: 1 }, /blocker/], ['not complete', cw({ ready: false }), {}, /not complete/], ['intent not confirmed', cw({ intentConfirmed: false }), {}, /not complete/], ['a batch ticket', cw({ batch: true }), {}, /batch/], ['an epic', cw({ issueType: 'Epic' }), {}, /epic/], ['switch off', cw({}, state()), {}, /off/], ['stop all', cw({}, state(ALL_ON, true)), {}, /Stop all/]] as const) {
    const r = await c.run(o);
    assert.equal(r.created, false, name);
    assert.match(r.why ?? '', why, name);
    assert.deepEqual(c.created, [], `${name}: nothing was created`);
    assert.equal(c.l.rows().length, 0, `${name}: nothing logged as done`);
  }
});

test('Create when confirmed never makes a new label or component (that is always the person\'s), but a lifecycle label like refine-by-devs is J.O.B.S\'s own', async () => {
  const fresh = cw({ labels: ['brand-new-label'] });
  const r = await fresh.run();
  assert.equal(r.created, false);
  assert.match(r.why!, /"brand-new-label" does not exist yet: creating one is always yours/);
  assert.deepEqual(fresh.created, []);
  assert.equal((await cw({ components: ['Brand New'] }).run()).created, false);
  assert.equal((await cw({ labels: ['basket', 'refine-by-devs'] }).run()).created, true);
});

// ---- never automated, for EVERY switch ------------------------------------------------------------------------------------------------------------------------------

const FORBIDDEN_OPS: PoWriteOp[] = [
  { kind: 'restore', key: 'SHOP-41', field: 'description', text: 'x' },
  { kind: 'researchSection', key: 'SHOP-41', section: '## PO Research\n- x' },
  { kind: 'comment', key: 'SHOP-41', text: 'The answer is 7 days.' },
  { kind: 'labels', key: 'SHOP-41', add: ['brand-new'], remove: [] },
  { kind: 'components', key: 'SHOP-41', add: ['Brand New'], remove: [] },
  { kind: 'epic', key: 'SHOP-41', epic: 'SHOP-3' },
  { kind: 'lifecycle', key: 'SHOP-41', add: ['backlog-ready'], remove: [], mode: 'labels' },
  { kind: 'close', key: 'SHOP-41', how: 'done' },
  { kind: 'createEpic', key: 'Ticket #1', project: 'SHOP', name: 'A new epic' },
  { kind: 'createComponent', key: 'Ticket #1', project: 'SHOP', name: 'Brand New' },
  { kind: 'reaction', key: 'SHOP-41', commentId: '1', reaction: 'up' },
];

test('NEVER AUTOMATED at the ONE writer: with every switch on, a standing consent writes no intent, no answer, no epic or label, no close, no one else\'s text; a link and a create are the only ops it covers', async () => {
  assert.deepEqual([...AUTONOMY_OPS].sort(), ['createTicket', 'link']);
  const jira = new FakeJira({ fields: [{ id: 'customfield_10200', name: 'Acceptance Criteria', custom: true, type: 'string' }], issues: { 'SHOP-41': { key: 'SHOP-41', fields: { description: 'x' } } as never } });
  const writer = new JiraPoWriter({ jira, runId: () => 'r', gate: { mode: async () => 'po', stopped: async () => false } });
  for (const op of FORBIDDEN_OPS) {
    const out = await writer.apply(op, consentFor('autonomy', 'standing consent'));
    assert.equal(out.kind, 'refused', op.kind);
    assert.match((out as { reason: string }).reason, /never done by an autonomy switch/, op.kind);
  }
  assert.equal(jira.writes().length, 0, 'not one write reached Jira');
  const link = await writer.apply({ kind: 'link', key: 'SHOP-41', to: 'SHOP-30' }, consentFor('autonomy', 'link'));
  assert.equal(link.kind, 'written');
  assert.deepEqual(jira.of('linkIssues').map((c) => c.args['type']), ['Relates'], 'Link duplicates is "relates to", never a duplicate link, never a close');
});

test('NEVER AUTOMATED at the registry: with the autonomy origin, every action but createDraft is refused before it runs (the intent, an answer, an epic or label, a close, another person\'s text), for every switch state', async () => {
  assert.deepEqual([...AUTONOMY_ACTIONS], ['createDraft']);
  const rig = createRig();
  const jira = new FakeJira();
  const registry = new PoActionRegistry({ ...rig.ports, writer: new JiraPoWriter({ jira, runId: () => 'r' }) });
  const forbidden = PO_ACTION_IDS.filter((id) => id !== 'createDraft');
  assert.ok(forbidden.length >= 49);
  for (const id of forbidden) {
    const r = await registry.invoke(id, {}, { origin: 'autonomy', consent: consentFor('autonomy', 'standing') });
    assert.equal(r.ok, false, id);
    assert.equal((r as { refusal: string }).refusal, 'no-consent', id);
    assert.match(r.message, /never done by an autonomy switch/, id);
  }
  for (const id of ['fillSection', 'confirmWhatWhy', 'acceptSuggestion', 'quickReply', 'recordDecision', 'answerGap', 'closeTicket', 'createEpic', 'createComponent', 'setLabels', 'setEpic', 'revertChange']) assert.ok(forbidden.includes(id as never), `${id} is among the refused`);
  assert.equal(jira.writes().length, 0);
  const guard = PO_ACTIONS.find((d) => d.id === 'createDraft')!;
  assert.equal(guard.kind, 'write');
  // a standing autonomy consent is not a panel click, and a panel click is not an autonomy consent
  const asked = registry.confirmationFor('createDraft', { draftId: 'Ticket #9' });
  assert.ok(asked.ok);
  const wrongOrigin = await registry.invoke('createDraft', { draftId: 'Ticket #9' }, { origin: 'panel', consent: consentFor('autonomy', (asked as { text: string }).text) });
  assert.equal(wrongOrigin.ok, false);
  assert.match(wrongOrigin.message, /only counts for the switch that gave it/);
  assert.equal(NEVER_AUTOMATED.length, 7);
});

test('the log is persisted: entries survive a reload, newest last, capped, each with its switch', () => {
  let disk: LoggedAct[] = [];
  const file = { read: () => JSON.parse(JSON.stringify(disk)) as LoggedAct[], write: (v: LoggedAct[]) => void (disk = JSON.parse(JSON.stringify(v)) as LoggedAct[]) };
  const a = new AutonomyLog(file, 3);
  for (let i = 0; i < 5; i++) a.record({ at: i, switch: i % 2 ? 'settle' : 'exactMatches', key: `SHOP-${i}`, what: `act ${i}`, undoable: i % 2 === 0 });
  const b = new AutonomyLog(file, 3);
  assert.deepEqual(b.list().map((e) => e.key), ['SHOP-2', 'SHOP-3', 'SHOP-4']);
  assert.ok(b.list().every((e) => PO_SWITCHES.includes(e.switch)));
  assert.equal(b.markUndone('nope'), undefined);
});
