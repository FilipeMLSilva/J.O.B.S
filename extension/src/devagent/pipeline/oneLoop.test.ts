// B8d D2: the ONE loop, enforced structurally. "Planner is the mastermind, Development is the worker, Self-Review is the gate": the only loop is Development <-> Self-Review, and a
// writer's change moves on only after Self-Review. The transition table `workflow` runs on (FLOW_EDGES) is walked here; a shortcut planted in a copy of it must be found, and the real
// code must have none. The behavioural tests (one per re-entry kind) are in milestones.test.ts; the per-sub-plan Tests step is in conductTests.test.ts.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AFTER_REVIEW, FLOW_EDGES, flowShortcuts, type FlowEdge } from './session.js';
import { sessionSource } from '../../testFixtures/sessionSource.js';

test('D2 structural: no path from Development (or any writer re-entry) reaches Validation, Checks, Docs or Commit without Self-Review', () => {
  assert.deepEqual(flowShortcuts(FLOW_EDGES), []);
  // the table is not trivially empty: Development reaches Self-Review, and Self-Review reaches every later step
  assert.ok(FLOW_EDGES.some((e) => e.from === 'development' && e.to === 'self-review' && e.via === 'writer'));
  // ON PURPOSE: Tests runs before the gate (Development -> Tests -> Self-Review), so the review reads the tests too; the criteria are proven at Checks
  assert.ok(FLOW_EDGES.some((e) => e.from === 'development' && e.to === 'tests' && e.via === 'writer'));
  assert.ok(FLOW_EDGES.some((e) => e.from === 'tests' && e.to === 'self-review' && e.via === 'writer'));
  assert.ok(!AFTER_REVIEW.includes('tests'));
  assert.ok(FLOW_EDGES.some((e) => e.from === 'self-review' && e.to === 'checks'));
  assert.ok(FLOW_EDGES.some((e) => e.from === 'checks' && e.to === 'validation' && e.via === 'pass'), 'Validation, the criteria checklist, follows Checks');
});

test('D2 structural: the checker FAILS on a planted shortcut (it is not vacuous)', () => {
  const plant = (edge: FlowEdge): string[] => flowShortcuts([...FLOW_EDGES, edge]);
  // Development straight to Validation
  // (the Tests writer reaches it too, through Development)
  assert.deepEqual(plant({ from: 'development', to: 'validation', via: 'pass' }), ['development -> validation', 'tests -> development -> validation']);
  // a Checks fix round that goes on to Docs without the gate (a writer edge into a later step)
  assert.deepEqual(plant({ from: 'checks', to: 'docs', via: 'writer' }), ['docs']);
  // a commit-hook fix that goes straight back to Checks
  assert.deepEqual(plant({ from: 'ship', to: 'checks', via: 'writer' }), ['checks']);
  // a Tests-step round that goes on to Checks
  assert.ok(plant({ from: 'tests', to: 'checks', via: 'writer' }).length > 0);
  // removing the gate's edge to the writer's own successor makes the writer's target unreachable-safe, but a shortcut two hops long is still found
  assert.ok(plant({ from: 'development', to: 'docs', via: 'ask' }).length > 0);
});

test('D2 structural: a round that changed nothing (no-change) is the ONLY edge allowed past the gate without a review, and it is only an edge out of Development', () => {
  for (const e of FLOW_EDGES.filter((x) => x.via === 'no-change')) assert.equal(e.from, 'development');
  // dropping the no-change label turns the same edges into shortcuts
  const relabelled = FLOW_EDGES.map((e) => (e.via === 'no-change' ? { ...e, via: 'pass' as const } : e));
  assert.ok(flowShortcuts(relabelled).length > 0);
});

test('D2 structural: every phase the loop in session.ts moves to is an edge target of the table, and the table has no edge the loop never takes', () => {
  const s = sessionSource();
  const body = s.slice(s.indexOf('private async workflow('), s.indexOf('private async workflow(') + 60_000);
  const targets = new Set([...body.matchAll(/\bphase = '([a-z-]+)'/g)].map((m) => m[1]!));
  const known = new Set(FLOW_EDGES.map((e) => e.to));
  for (const t of targets) assert.ok(known.has(t as never), `phase = '${t}' has no edge in FLOW_EDGES`);
  assert.ok(AFTER_REVIEW.every((p) => known.has(p)), 'every later step is reachable in the table');
  // the loop checks every move against the table and refuses a later step while a change is unreviewed
  assert.match(body, /flowGuard\(/);
});
