// No developer portal (none set, or "I don't have one" in the wizard: jobs.budget.portal.enabled false reads as unconfigured) means no
// budget bar at all, and no "Budget Login is Stale"; a portal that is set up but signed out still shows its grey bar. And the wizard's Budget
// portal step reads the hub's answer the same way.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BudgetHub } from './hub.js';
import { BudgetSourceService, type BudgetSource } from './source.js';
import { RunLedger, calibrationOf, estimateView, memoryRunStore } from './spend.js';
import type { PortalFailure } from './portal.js';
import { portalReadResult } from '../wizard/budgetStep.js';

async function hubWith(reason: PortalFailure, kept?: BudgetSource): Promise<BudgetHub> {
  const source = new BudgetSourceService({
    readPortal: async () => ({ ok: false, reason, message: `the portal: ${reason}` }),
    own: () => ({ usedUsd: 10, capUsd: 30 }),
    logOnce: () => undefined,
    ...(kept ? { lastPortal: { load: () => kept, save: () => undefined } } : {}),
  });
  await source.refresh();
  return new BudgetHub(new RunLedger({ store: memoryRunStore(), idleMs: () => 60_000 }), source);
}

test('an unconfigured or switched-off portal shows no bar and no stale login, even with an estimate or an old read to show', async () => {
  const off = await hubWith('unconfigured', { kind: 'portal', limit: 30, used: 5, remaining: 25, fetchedAt: 1 });
  assert.equal(off.bar(), undefined);
  assert.equal(off.needsSignIn(), false);
  const estimated = await hubWith('unconfigured');
  assert.equal(estimated.bar(), undefined);
});

test('a portal that is set up but signed out keeps its grey bar and asks for the sign-in', async () => {
  const hub = await hubWith('signed-out');
  assert.equal(hub.bar()?.tone, 'grey');
  assert.equal(hub.needsSignIn(), true);
});

test('the wizard test read: a fresh portal read passes with what is left; an estimate or an old read does not', async () => {
  const fresh = { get: () => ({ kind: 'portal', limit: 30, used: 17.5, remaining: 12.5, resetAt: '2026-12-01T00:00:00Z' }) as BudgetSource, portalProblem: () => undefined };
  assert.deepEqual(portalReadResult(fresh), { ok: true, text: 'Remaining $12.50 of $30.00 (resets 2026-12-01).' });
  const stale = { get: () => ({ kind: 'portal', limit: 30, used: 5, remaining: 25, stale: true }) as BudgetSource, portalProblem: () => 'Sign in to the developer portal again.' };
  assert.deepEqual(portalReadResult(stale), { ok: false, text: 'Sign in to the developer portal again.' });
  assert.equal(portalReadResult(undefined).ok, false);
});

test('The estimate is NOT scaled by the portal: the hover shows both figures side by side: the portal real spend and J.O.B.S own logged estimate', async () => {
  const now = Date.UTC(2026, 10, 19, 12);
  const kept: BudgetSource = { kind: 'portal', limit: 1000, used: 658, remaining: 342, fetchedAt: now - 3_600_000 };
  const source = new BudgetSourceService({ readPortal: async () => ({ ok: false, reason: 'signed-out', message: 'x' }), own: () => ({ usedUsd: 12, capUsd: undefined }), logOnce: () => undefined, lastPortal: { load: () => kept, save: () => undefined } });
  await source.refresh();
  let clock = now - 86_400_000;
  const runs = new RunLedger({ store: memoryRunStore(), idleMs: () => 1, now: () => clock });
  for (let i = 0; i < 5; i++) {
    runs.begin('review', `ABC-${i}`, 'ABC');
    runs.cost('plan', 'opus', 41); // $0.41
    clock += 60_000;
  }
  const upTo: number[] = [];
  const hub = new BudgetHub(runs, source, undefined, () => now, (at) => (upTo.push(at), 11.66));
  const cal = hub.calibration()!;
  assert.deepEqual(cal, { portalUsd: 658, loggedUsd: 11.66 });
  assert.deepEqual(upTo, [kept.fetchedAt], "J.O.B.S's own spend is counted up to the portal's read, not past it");
  const v = hub.estimate('review', 'ABC');
  assert.match(v.text, /^Estimate \$0\.41 · 0% of the \$342\.00 left$/, 'the recorded median, nothing scaled');
  assert.equal(v.estimateUsd, 0.41);
  assert.match(v.title, /Both figures, nothing scaled: the developer portal's real spend this period \$658\.00; J\.O\.B\.S's own logged estimate this period \$11\.66/);
  // A read of an earlier month, too little logged, or no portal: the recorded median, said as J.O.B.S's own calls plus the runs' chat turns.
  const old = new BudgetHub(runs, source, undefined, () => Date.UTC(2026, 11, 2), () => 11.66);
  assert.equal(old.calibration(), undefined);
  assert.equal(calibrationOf(658, 0.5), undefined);
  assert.deepEqual(calibrationOf(5, 10), { portalUsd: 5, loggedUsd: 10 }, 'shown as read, never scaled');
  assert.match(estimateView({ ok: true, usd: 0.41, n: 5, narrowed: false, scope: '' }, 'start', 342).title, /J\.O\.B\.S's own model calls plus the runs' chat turns/);
});
