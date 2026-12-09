// M2: the ITSM model, rule by rule: the SLA thresholds (50 / 75 / breached / paused), the binding SLA, the phase table, the owner tone
// (blue "In Progress by Other", then yellow / red as the SLA closes in), the "Needs X" labels, an unknown state, and the row's meta line.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindingSla, classifyItsm, itsmMeta, slaTone, stateKind, timeLeftLabel, type Counterpart } from './model.js';
import type { ItsmLink, ItsmRecord, ItsmSla } from './types.js';

const NOW = Date.UTC(2026, 10, 16, 14, 30, 0);
const min = (n: number): number => n * 60_000;

const sla = (pct: number, o: Partial<ItsmSla> = {}): ItsmSla => ({ name: 'Resolution', percentage: pct, breached: false, stage: 'in_progress', plannedEnd: NOW + min(38), ...o });

function rec(o: Partial<ItsmRecord> = {}): ItsmRecord {
  return { sysId: 'a'.repeat(32), number: 'INC0012345', table: 'incident', className: 'Incident', shortDescription: 'Checkout times out', state: { value: '2', label: 'In Progress' }, group: { sysId: 'g1', name: 'Payments' }, assignee: { sysId: 'me', name: 'Alice' }, assignedToMe: true, inMyGroup: true, watching: false, openedByMe: false, updatedAt: '', modCount: 1, sla: [], ...o };
}
const cp = (o: Partial<Counterpart> = {}): Counterpart => ({ key: 'ABC-131', runStarted: false, prs: [], repos: 0, ...o });
const classify = (r: ItsmRecord, o: { counterpart?: Counterpart; link?: ItsmLink } = {}) => classifyItsm(r, { now: NOW, ...o });

// ---- the SLA ----

test('SLA tone: grey under 50, yellow from 50, red from 75, red once breached whatever the percentage', () => {
  assert.equal(slaTone({ percentage: 49.9, breached: false }), 'grey');
  assert.equal(slaTone({ percentage: 50, breached: false }), 'yellow');
  assert.equal(slaTone({ percentage: 74.9, breached: false }), 'yellow');
  assert.equal(slaTone({ percentage: 75, breached: false }), 'red');
  assert.equal(slaTone({ percentage: 10, breached: true }), 'red');
});

test('a paused SLA is grey and says "SLA paused", whatever its percentage', () => {
  assert.equal(slaTone({ percentage: 90, breached: false, paused: true }), 'grey');
  const v = bindingSla([sla(90, { stage: 'paused' })], NOW)!;
  assert.equal(v.tone, 'grey');
  assert.equal(v.paused, true);
  assert.equal(v.label, 'SLA paused');
});

test('the binding SLA is the most urgent live clock: breached first, then the furthest along; achieved ones do not count', () => {
  const v = bindingSla([sla(30, { name: 'A' }), sla(80, { name: 'B' }), sla(100, { name: 'C', stage: 'achieved' })], NOW)!;
  assert.equal(v.name, 'B');
  assert.equal(v.tone, 'red');
  const w = bindingSla([sla(95, { name: 'late' }), sla(20, { name: 'breached', breached: true })], NOW)!;
  assert.equal(w.name, 'breached');
  assert.equal(bindingSla([sla(100, { stage: 'achieved' })], NOW), undefined);
  assert.equal(bindingSla([], NOW), undefined);
});

test('a running clock binds over a paused one; only when all are paused is the item paused', () => {
  assert.equal(bindingSla([sla(90, { name: 'held', stage: 'paused' }), sla(10, { name: 'running' })], NOW)!.name, 'running');
  assert.equal(bindingSla([sla(90, { stage: 'paused' }), sla(10, { stage: 'paused' })], NOW)!.paused, true);
});

test('time left reads as the design says: minutes, hours and minutes, whole hours, days; a breached clock says how long ago', () => {
  assert.equal(timeLeftLabel(min(38)), '38 min left');
  assert.equal(timeLeftLabel(min(130)), '2 h 10 min left');
  assert.equal(timeLeftLabel(min(240)), '4 h left');
  assert.equal(timeLeftLabel(min(2 * 1440 + 30)), '2 d left');
  assert.equal(bindingSla([sla(100, { breached: true, plannedEnd: NOW - min(12) })], NOW)!.label, 'Breached 12 min ago');
});

// ---- the state ----

test('the instance state label is read by its words, per table', () => {
  assert.equal(stateKind('New'), 'new');
  assert.equal(stateKind('Open'), 'new');
  assert.equal(stateKind('In Progress'), 'in-progress');
  assert.equal(stateKind('Work in Progress'), 'in-progress');
  assert.equal(stateKind('Implement'), 'in-progress');
  assert.equal(stateKind('On Hold'), 'on-hold');
  assert.equal(stateKind('Pending'), 'on-hold');
  assert.equal(stateKind('Resolved'), 'resolved');
  assert.equal(stateKind('Closed'), 'closed');
  assert.equal(stateKind('Closed Incomplete'), 'closed');
  assert.equal(stateKind('Canceled'), 'closed');
  assert.equal(stateKind('Awaiting Vendor Triage Board'), 'on-hold');
  assert.equal(stateKind('Frobnicating'), 'unknown');
});

// ---- the phase table ----

test('New: unassigned. In my group it says Needs assignee; otherwise plain New', () => {
  const mine = classify(rec({ state: { value: '1', label: 'New' }, assignee: undefined, assignedToMe: false, inMyGroup: true }));
  assert.equal(mine.phase, 'new');
  assert.equal(mine.label, 'Needs assignee');
  assert.equal(mine.need, 'assignee');
  const watched = classify(rec({ state: { value: '1', label: 'New' }, assignee: undefined, assignedToMe: false, inMyGroup: false, watching: true }));
  assert.equal(watched.label, 'New');
  assert.equal(watched.need, undefined);
});

test('Triage: In Progress, assigned to me, no Jira. Not triaged yet says Needs triage; triaged says Triage', () => {
  const c = classify(rec());
  assert.equal(c.phase, 'triage');
  assert.equal(c.label, 'Needs triage');
  assert.equal(c.need, 'triage');
  const done = classify(rec(), { link: { triaged: true } });
  assert.equal(done.phase, 'triage');
  assert.equal(done.label, 'Triage');
  assert.equal(done.need, undefined);
});

test('Fixing: a Jira counterpart whose run or ticket has started', () => {
  assert.equal(classify(rec(), { counterpart: cp({ runStarted: true }) }).phase, 'fixing');
  assert.equal(classify(rec(), { counterpart: cp({ runStarted: true }) }).label, 'Fixing');
  assert.equal(classify(rec(), { counterpart: cp({ status: 'In Progress' }) }).phase, 'fixing');
});

test('Needs start: a counterpart exists and nothing has started', () => {
  const c = classify(rec(), { counterpart: cp({ status: 'To Do' }) });
  assert.equal(c.phase, 'start-pending');
  assert.equal(c.label, 'Needs start');
  assert.equal(c.need, 'start');
});

test('Fix in review: the counterpart has an open PR; one waiting PR keeps its plain words', () => {
  const two = classify(rec(), { counterpart: cp({ prs: [{ label: 'Waiting on CI', stateId: 'waiting-on-ci' }, { label: 'Waiting on reviews', stateId: 'waiting-on-reviews' }], repos: 2 }) });
  assert.equal(two.phase, 'fix-in-review');
  assert.equal(two.label, 'Fix in review');
  const one = classify(rec(), { counterpart: cp({ prs: [{ label: 'Waiting on CI', stateId: 'waiting-on-ci' }], repos: 1 }) });
  assert.equal(one.phase, 'fix-in-review');
  assert.equal(one.label, 'Waiting on CI');
  const needs = classify(rec(), { counterpart: cp({ prs: [{ label: 'Changes requested', stateId: 'changes-requested' }], repos: 1 }) });
  assert.equal(needs.label, 'Fix in review');
});

test('On hold: any assignment, with its reason; a paused SLA keeps the dot grey', () => {
  const c = classify(rec({ state: { value: '3', label: 'On Hold' }, holdReason: 'Awaiting caller', sla: [sla(80, { stage: 'paused' })] }));
  assert.equal(c.phase, 'on-hold');
  assert.equal(c.label, 'On hold');
  assert.equal(c.tone, 'grey');
  assert.match(c.reason, /Awaiting caller/);
  assert.match(c.reason, /paused/);
  const running = classify(rec({ state: { value: '3', label: 'On Hold' }, sla: [sla(80)] }));
  assert.equal(running.tone, 'red', 'an on-hold item whose clock still runs keeps the SLA colour');
});

test('Resolved is read-only and grey; Closed and Canceled are phase closed (they leave the section)', () => {
  const r = classify(rec({ state: { value: '6', label: 'Resolved' }, sla: [sla(90)] }));
  assert.equal(r.phase, 'resolved');
  assert.equal(r.label, 'Resolved');
  assert.equal(r.tone, 'grey');
  assert.equal(classify(rec({ state: { value: '7', label: 'Closed' } })).phase, 'closed');
  assert.equal(classify(rec({ state: { value: '8', label: 'Canceled' } })).phase, 'closed');
});

test('an unknown state shows as its own label, neutral, and is reported once by name', () => {
  const c = classify(rec({ state: { value: '99', label: 'Frobnicating' }, sla: [sla(90)] }));
  assert.equal(c.phase, 'unknown');
  assert.equal(c.label, 'Frobnicating');
  assert.equal(c.tone, 'grey');
  assert.equal(c.unknownState, 'Frobnicating');
  assert.equal(classify(rec()).unknownState, undefined);
});

// ---- tone ----

test('the row takes the SLA colour: grey, yellow, red', () => {
  assert.equal(classify(rec({ sla: [sla(10)] })).tone, 'grey');
  assert.equal(classify(rec({ sla: [sla(60)] })).tone, 'yellow');
  assert.equal(classify(rec({ sla: [sla(82)] })).tone, 'red');
  assert.equal(classify(rec({ sla: [sla(5, { breached: true })] })).tone, 'red');
});

test('assigned to anyone but me: blue "In Progress by Other" while the SLA is calm, then yellow, then red', () => {
  const bob = { assignee: { sysId: 'bob', name: 'Bob' }, assignedToMe: false };
  const calm = classify(rec({ ...bob, sla: [sla(10)] }));
  assert.equal(calm.label, 'In Progress by Other');
  assert.equal(calm.tone, 'blue');
  const closing = classify(rec({ ...bob, sla: [sla(60)] }));
  assert.equal(closing.label, 'In Progress by Other');
  assert.equal(closing.tone, 'yellow');
  assert.equal(classify(rec({ ...bob, sla: [sla(80)] })).tone, 'red');
  assert.equal(classify(rec({ ...bob, sla: [sla(1, { breached: true })] })).tone, 'red');
  assert.equal(classify(rec({ ...bob })).tone, 'blue', 'no SLA at all: blue');
});

test('assigned to me is never blue: it keeps the SLA colour', () => {
  assert.equal(classify(rec({ sla: [sla(10)] })).tone, 'grey');
});

test('an unassigned item is never "In Progress by Other"', () => {
  const c = classify(rec({ state: { value: '1', label: 'New' }, assignee: undefined, assignedToMe: false }));
  assert.notEqual(c.label, 'In Progress by Other');
});

// ---- Needs X labels ----

test('Needs routing and Needs approval come from the lifecycle memory (B4 sets them) and beat the phase wording', () => {
  const routing = classify(rec(), { link: { triaged: true, needs: 'routing' } });
  assert.equal(routing.label, 'Needs routing');
  assert.equal(routing.need, 'routing');
  const approval = classify(rec(), { counterpart: cp({ runStarted: true }), link: { needs: 'approval' } });
  assert.equal(approval.label, 'Needs approval');
  assert.equal(approval.need, 'approval');
  assert.equal(approval.phase, 'fixing');
});

test('a row held by someone else never says Needs X (nothing waits on me)', () => {
  const c = classify(rec({ assignee: { sysId: 'bob', name: 'Bob' }, assignedToMe: false }), { link: { needs: 'routing' } });
  assert.equal(c.need, undefined);
});

// ---- meta ----

test('the meta line: group (or Jira key), repos, hold reason, time left', () => {
  const r = rec({ sla: [sla(40)] });
  assert.equal(itsmMeta(r, classify(r)), 'Payments · 38 min left');
  const g = rec({ sla: [sla(40, { plannedEnd: NOW + min(130) })] });
  assert.equal(itsmMeta(g, classify(g, { counterpart: cp({ runStarted: true, repos: 2 }) }), cp({ repos: 2 })), 'ABC-131 · 2 repos · 2 h 10 min left');
  const one = rec({ sla: [sla(40, { plannedEnd: NOW + min(240) })] });
  assert.equal(itsmMeta(one, classify(one, { counterpart: cp() }), cp({ repos: 1 })), 'ABC-131 · 4 h left');
  const hold = rec({ state: { value: '3', label: 'On Hold' }, holdReason: 'Awaiting caller', group: undefined, sla: [sla(90, { stage: 'paused' })] });
  assert.equal(itsmMeta(hold, classify(hold)), 'Awaiting caller · SLA paused');
  const nosla = rec({ group: undefined });
  assert.equal(itsmMeta(nosla, classify(nosla)), '');
});
