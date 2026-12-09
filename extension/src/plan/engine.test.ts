import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlanEngine } from './engine.js';
import { FakePlanSidecar, FakePlanUi } from './fakePorts.js';
import type { PlanPayload } from './ports.js';

const plan: PlanPayload = {
  version: 3,
  milestones: [
    { id: 'a', name: 'Implement', breakpoint: 'diff touches planned files', deps: [], state: 'passed' },
    { id: 'b', name: 'Test', breakpoint: 'tests exit 0', deps: ['a'], state: 'needsRerun', repo: 'acme/api' },
  ],
  history: [
    { version: 1, reason: 'first cut', change: 'create' },
    { version: 2, reason: 'implemented', change: 'pass a' },
    { version: 3, reason: 'spec moved', change: 'reopen a' },
  ],
};

test('showPlan lists plans, shows the picked one with states and reasons', async () => {
  const sidecar = new FakePlanSidecar({
    'plan/list': { plans: [{ ticketId: 'T-1', version: 3, milestones: 2, passed: 1, needsRerun: 1 }] },
    'plan/get': { plan },
  });
  const ui = new FakePlanUi('T-1');
  const md = await new PlanEngine({ sidecar, ui, storagePath: '/s' }).showPlan();

  assert.deepEqual(sidecar.calls[1], { method: 'plan/get', params: { storagePath: '/s', ticketId: 'T-1' } });
  assert.equal(ui.picked[0]?.items[0]?.detail, 'version 3, 1 of 2 passed, 1 to re-run');
  assert.ok(md?.includes('# Plan for T-1'));
  assert.ok(md?.includes('- [x] **Implement**'));
  assert.ok(md?.includes('- [!] **Test** (acme/api)'));
  assert.ok(md?.includes('1 milestone(s) need a re-run'));
  assert.ok(md !== undefined && md.indexOf('v3: spec moved') < md.indexOf('v1: first cut'));
  assert.equal(ui.shown.length, 1);
});

test('showPlan with no plans says so and shows nothing', async () => {
  const sidecar = new FakePlanSidecar({ 'plan/list': { plans: [] } });
  const ui = new FakePlanUi('T-1');
  assert.equal(await new PlanEngine({ sidecar, ui, storagePath: '/s' }).showPlan(), undefined);
  assert.equal(ui.shown.length, 0);
  assert.ok(ui.messages[0]?.includes('no plans yet'));
});

test('showPlan survives a sidecar error and a dismissed picker', async () => {
  const bad = new FakePlanSidecar({ 'plan/get': new Error('boom') });
  const ui = new FakePlanUi();
  assert.equal(await new PlanEngine({ sidecar: bad, ui, storagePath: '/s' }).showPlan('T-2'), undefined);
  assert.ok(ui.messages[0]?.includes('boom'));

  const sidecar = new FakePlanSidecar({
    'plan/list': { plans: [{ ticketId: 'T-1', version: 1, milestones: 1, passed: 0, needsRerun: 0 }] },
  });
  const dismissed = new FakePlanUi(undefined);
  assert.equal(await new PlanEngine({ sidecar, ui: dismissed, storagePath: '/s' }).showPlan(), undefined);
  assert.equal(dismissed.shown.length, 0);
});
