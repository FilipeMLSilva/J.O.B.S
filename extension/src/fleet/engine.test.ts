import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakePlanSidecar, FakePlanUi } from '../plan/fakePorts.js';
import { FleetEngine } from './engine.js';
import type { FleetPayload, RoutingRepo } from './ports.js';

const fleet: FleetPayload = {
  ticketId: 'T-1',
  version: 4,
  repos: [
    { repo: 'acme/lib', state: 'done', passed: 3, total: 3, blockedOn: [] },
    { repo: 'acme/api', state: 'blocked', passed: 0, total: 3, blockedOn: ['acme/lib'] },
  ],
};

const list = { plans: [{ ticketId: 'T-1', version: 4, milestones: 6, passed: 3, needsRerun: 0 }] };

function engine(sidecar: FakePlanSidecar, ui: FakePlanUi, repos: RoutingRepo[]): FleetEngine {
  return new FleetEngine({ sidecar, ui, settings: { readRepos: () => repos }, storagePath: '/s' });
}

test('fleet view shows a row per repo and the drift found in configured repos', async () => {
  const sidecar = new FakePlanSidecar({
    'plan/list': list,
    'route/fleet': fleet,
    'route/drift': {
      drift: [
        {
          package: 'npm:react',
          kind: 'major',
          versions: [
            { repo: 'acme/lib', version: '^18.0.0' },
            { repo: 'acme/api', version: '^17.0.0' },
          ],
        },
      ],
      checked: [
        { repo: 'acme/lib', packages: 4 },
        { repo: 'acme/api', packages: 5 },
      ],
    },
  });
  const ui = new FakePlanUi('T-1');
  const md = await engine(sidecar, ui, [
    { name: 'acme/lib', path: '/r/lib' },
    { name: 'acme/api', path: '/r/api' },
    { name: 'acme/nopath' },
  ]).showFleet();

  assert.deepEqual(sidecar.calls.find((c) => c.method === 'route/drift'), {
    method: 'route/drift',
    params: {
      repos: [
        { name: 'acme/lib', path: '/r/lib' },
        { name: 'acme/api', path: '/r/api' },
      ],
    },
  });
  assert.ok(md?.includes('| acme/api | blocked | 0 of 3 | acme/lib |'));
  assert.ok(md?.includes('| acme/lib | done | 3 of 3 | - |'));
  assert.ok(md?.includes('**npm:react** (major): acme/lib ^18.0.0; acme/api ^17.0.0'));
});

test('without two repo paths the drift check is skipped and says why', async () => {
  const sidecar = new FakePlanSidecar({ 'plan/list': list, 'route/fleet': fleet });
  const ui = new FakePlanUi('T-1');
  const md = await engine(sidecar, ui, [{ name: 'acme/lib', path: '/r/lib' }]).showFleet();
  assert.ok(md?.includes('Not checked: set a local path for at least two repos'));
  assert.ok(!sidecar.calls.some((c) => c.method === 'route/drift'));
});

test('a failing drift check still shows the fleet; a failing fleet shows a message', async () => {
  const sidecar = new FakePlanSidecar({ 'route/fleet': fleet, 'route/drift': new Error('no access') });
  const ui = new FakePlanUi();
  const md = await engine(sidecar, ui, [
    { name: 'a', path: '/a' },
    { name: 'b', path: '/b' },
  ]).showFleet('T-1');
  assert.ok(md?.includes('Drift check failed: no access'));

  const bad = new FakePlanSidecar({ 'route/fleet': new Error('no plan') });
  const ui2 = new FakePlanUi();
  assert.equal(await engine(bad, ui2, []).showFleet('T-9'), undefined);
  assert.ok(ui2.messages[0]?.includes('no plan'));
});

test('when the mechanism is exposed the fleet and drift views read repos.json, not the jobs.routing.repos setting', async () => {
  const sidecar = new FakePlanSidecar({
    'plan/list': list,
    'route/fleet': fleet,
    'expose/repos': {
      exposed: true,
      repos: [
        { name: 'acme/lib', path: '/exposed/lib' },
        { name: 'acme/api', path: '/exposed/api' },
      ],
    },
    'route/drift': { drift: [], checked: [{ repo: 'acme/lib', packages: 1 }, { repo: 'acme/api', packages: 1 }] },
  });
  const ui = new FakePlanUi('T-1');
  // The setting names other repos with other paths: it must be ignored while exposed.
  await engine(sidecar, ui, [
    { name: 'setting/one', path: '/setting/one' },
    { name: 'setting/two', path: '/setting/two' },
  ]).showFleet();
  assert.deepEqual(sidecar.calls.find((c) => c.method === 'route/drift')?.params, {
    repos: [
      { name: 'acme/lib', path: '/exposed/lib' },
      { name: 'acme/api', path: '/exposed/api' },
    ],
  });
});

test('exposed with a single repo path the skip note names repos.json; not exposed, the setting is used', async () => {
  const exposed = new FakePlanSidecar({ 'plan/list': list, 'route/fleet': fleet, 'expose/repos': { exposed: true, repos: [{ name: 'acme/lib', path: '/r/lib' }] } });
  const md = await engine(exposed, new FakePlanUi('T-1'), [{ name: 'a', path: '/a' }, { name: 'b', path: '/b' }]).showFleet();
  assert.ok(md?.includes('the exposed repos.json'));
  assert.ok(!exposed.calls.some((c) => c.method === 'route/drift'));
  const off = new FakePlanSidecar({ 'plan/list': list, 'route/fleet': fleet, 'expose/repos': { exposed: false, repos: [] }, 'route/drift': { drift: [], checked: [] } });
  await engine(off, new FakePlanUi('T-1'), [{ name: 'a', path: '/a' }, { name: 'b', path: '/b' }]).showFleet();
  assert.deepEqual(off.calls.find((c) => c.method === 'route/drift')?.params, { repos: [{ name: 'a', path: '/a' }, { name: 'b', path: '/b' }] });
});
