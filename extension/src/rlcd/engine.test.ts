import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { RlcdEngine } from './engine.js';
import { FakeRlcdSettings, FakeRlcdSidecar, FakeRlcdUi } from './fakePorts.js';
import type { RlcdStatus } from './ports.js';

const status: RlcdStatus = {
  enabled: false,
  target: 0.95,
  minEvaluated: 73,
  allowList: ['route_repo', 'retry_or_stop'],
  ledgerRows: 412,
  kinds: [
    { kind: 'route_repo', labelled: 12, state: 'not_enough_data', train: 7, calibration: 2, evaluated: 3, needed: 73, reliability: [] },
    {
      kind: 'retry_or_stop',
      labelled: 400,
      state: 'calibrated',
      threshold: 0.962,
      wilson_lower: 0.953,
      accuracy: 0.981,
      covered: 120,
      evaluated: 80,
      reliability: [],
    },
  ],
};

test('show retrains, then renders per-kind status with "not enough data yet" and "calibrated at X"', async () => {
  const sidecar = new FakeRlcdSidecar({ 'rlcd/retrain': status });
  const ui = new FakeRlcdUi();
  const md = await new RlcdEngine({ sidecar, ui, settings: new FakeRlcdSettings(false), storagePath: '/s' }).show();

  assert.deepEqual(sidecar.calls[0], { method: 'rlcd/retrain', params: { storagePath: '/s', enabled: false } });
  assert.ok(md?.includes('Off (`jobs.localDecisions.enabled`)'));
  assert.ok(md?.includes('- **route_repo**: not enough data yet (12 labelled'));
  assert.ok(md?.includes('- **retry_or_stop**: calibrated at 0.962'));
  assert.ok(md?.includes('always ask, whatever the model says'));
  assert.equal(ui.shown.length, 1);
});

test('the setting is what the view reports, and what is sent to the sidecar', async () => {
  const sidecar = new FakeRlcdSidecar({ 'rlcd/retrain': status });
  const md = await new RlcdEngine({
    sidecar,
    ui: new FakeRlcdUi(),
    settings: new FakeRlcdSettings(true),
    storagePath: '/s',
  }).show();
  assert.deepEqual(sidecar.calls[0]?.params, { storagePath: '/s', enabled: true });
  assert.ok(md?.startsWith('# Local decisions\n\nOn:'));
});

test('a sidecar failure is shown as a message, never thrown', async () => {
  const ui = new FakeRlcdUi();
  const md = await new RlcdEngine({
    sidecar: new FakeRlcdSidecar({ 'rlcd/retrain': new Error('down') }),
    ui,
    settings: new FakeRlcdSettings(),
    storagePath: '/s',
  }).show();
  assert.equal(md, undefined);
  assert.ok(ui.messages[0]?.includes('down'));
});

test('package.json declares the setting default off and the command', () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  const prop = pkg.contributes.configuration.properties['jobs.localDecisions.enabled'];
  assert.equal(prop.type, 'boolean');
  assert.equal(prop.default, false);
  assert.ok(pkg.contributes.commands.some((c: { command: string }) => c.command === 'jobs.showLocalDecisions'));
});

test('undoLast opens the stores, undoes, and refreshes the popup list only when it was re-raised', async () => {
  const sidecar = new FakeRlcdSidecar({
    'decision/init': { ok: true },
    'decision/undoLast': { undone: true, reRaised: true, ledgerRowId: 'model:T-1:poll', ticketId: 'T-1', message: 'Undone. The decision is waiting for you again.' },
  });
  const ui = new FakeRlcdUi();
  const result = await new RlcdEngine({ sidecar, ui, settings: new FakeRlcdSettings(true), storagePath: '/s' }).undoLast();
  assert.equal(result?.undone, true);
  assert.deepEqual(
    sidecar.calls.map((c) => c.method),
    ['decision/init', 'decision/undoLast'],
  );
  assert.equal(ui.refreshed, 1);
  assert.ok(ui.messages[0]?.includes('waiting for you again'));

  const quiet = new FakeRlcdUi();
  await new RlcdEngine({
    sidecar: new FakeRlcdSidecar({
      'decision/init': { ok: true },
      'decision/undoLast': { undone: true, reRaised: false, message: 'Undone and counted as a wrong pick; not re-asked because the run has moved on.' },
    }),
    ui: quiet,
    settings: new FakeRlcdSettings(true),
    storagePath: '/s',
  }).undoLast();
  assert.equal(quiet.refreshed, 0);
});

test('undoLast with nothing to undo says so, and a sidecar failure is a message, never a throw', async () => {
  const ui = new FakeRlcdUi();
  const r = await new RlcdEngine({
    sidecar: new FakeRlcdSidecar({ 'decision/init': {}, 'decision/undoLast': { undone: false, message: 'There is no automatic decision to undo.' } }),
    ui,
    settings: new FakeRlcdSettings(),
    storagePath: '/s',
  }).undoLast();
  assert.equal(r?.undone, false);
  const ui2 = new FakeRlcdUi();
  const none = await new RlcdEngine({
    sidecar: new FakeRlcdSidecar({ 'decision/init': new Error('down') }),
    ui: ui2,
    settings: new FakeRlcdSettings(),
    storagePath: '/s',
  }).undoLast();
  assert.equal(none, undefined);
  assert.ok(ui2.messages[0]?.includes('down'));
});

test('the Local decisions view offers the undo only when there is an automatic decision to take back', async () => {
  const withAuto: RlcdStatus = { ...status, lastAutomatic: { ledgerRowId: 'model:T-1:poll', ticketId: 'T-1', at: 5 } };
  const sidecar = new FakeRlcdSidecar({
    'rlcd/retrain': withAuto,
    'decision/init': {},
    'decision/undoLast': { undone: true, reRaised: false, message: 'ok' },
  });
  const ui = new FakeRlcdUi();
  const md = await new RlcdEngine({ sidecar, ui, settings: new FakeRlcdSettings(true), storagePath: '/s' }).show();
  assert.ok(md?.includes('J.O.B.S: Undo last automatic decision'));
  assert.equal(ui.actions.length, 1);
  ui.actions[0]?.run();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(sidecar.calls.some((c) => c.method === 'decision/undoLast'));

  const none = new FakeRlcdUi();
  await new RlcdEngine({ sidecar: new FakeRlcdSidecar({ 'rlcd/retrain': status }), ui: none, settings: new FakeRlcdSettings(), storagePath: '/s' }).show();
  assert.equal(none.actions.length, 0);
});

test('package.json declares the undo command', () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
  assert.ok(pkg.contributes.commands.some((c: { command: string; title: string }) => c.command === 'jobs.undoLastAutomaticDecision' && c.title === 'J.O.B.S: Undo last automatic decision'));
});

test('the view lists every kind with its status, what feeds it, and the ask-only kinds with reasons', async () => {
  const full: RlcdStatus = {
    ...status,
    allowList: ['route_repo', 'retry_or_stop', 'read_ambiguity'],
    kinds: [
      { ...status.kinds[0]!, accepts: ['route_repo', 'route_ambiguous'] },
      { ...status.kinds[1]!, accepts: ['retry_or_stop', 'breakpoint_failed_twice', 'retry_or_park'] },
      { kind: 'read_ambiguity', labelled: 0, state: 'always_ask', accuracy: 0.9, reliability: [], accepts: ['read_ambiguity', 'interpretation_choice'] },
    ],
    askOnly: [{ kind: 'unrouted_repo', why: 'writes agent and skill files' }, { kind: 'review_post', why: 'posts a review' }],
    poAskOnly: 'PO rows carry no stated confidence.',
  };
  const md = await new RlcdEngine({
    sidecar: new FakeRlcdSidecar({ 'rlcd/retrain': full }),
    ui: new FakeRlcdUi(),
    settings: new FakeRlcdSettings(true),
    storagePath: '/s',
  }).show();
  assert.ok(md?.includes('- **route_repo** (learns from: route_repo, route_ambiguous): not enough data yet'));
  assert.ok(md?.includes('- **retry_or_stop** (learns from: retry_or_stop, breakpoint_failed_twice, retry_or_park): calibrated at 0.962'));
  assert.ok(md?.includes('- **read_ambiguity** (learns from: read_ambiguity, interpretation_choice): always asks'));
  assert.ok(md?.includes('- **unrouted_repo**: ask-only, writes agent and skill files.'));
  assert.ok(md?.includes('- **review_post**: ask-only, posts a review.'));
  assert.ok(md?.includes('- **PO interpretations**: ask-only. PO rows carry no stated confidence.'));
});
