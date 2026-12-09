import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GATEKEEPER_MESSAGE,
  SETUP_COMPLETED_KEY,
  WIZARD_AUTO_OPENED_KEY,
  isSetupCompleted,
  looksLikeGatekeeperBlock,
  markSetupCompleted,
  openWizardOnFirstRun,
  type StateStore,
} from './firstRun.js';

/** A fake `globalState`. */
function fakeState(initial: Record<string, unknown> = {}): StateStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>(Object.entries(initial));
  return {
    data,
    get: <T>(key: string) => data.get(key) as T | undefined,
    update: async (key, value) => void data.set(key, value),
  };
}

test('first run: the wizard opens, and only once across later activations', async () => {
  const state = fakeState();
  let opened = 0;
  assert.equal(await openWizardOnFirstRun(state, () => opened++), true);
  assert.equal(await openWizardOnFirstRun(state, () => opened++), false);
  assert.equal(await openWizardOnFirstRun(state, () => opened++), false);
  assert.equal(opened, 1);
  assert.equal(state.data.get(WIZARD_AUTO_OPENED_KEY), true);
});

test('the opened flag is written before the wizard opens', async () => {
  const state = fakeState();
  let flagAtOpen: unknown;
  await openWizardOnFirstRun(state, () => {
    flagAtOpen = state.data.get(WIZARD_AUTO_OPENED_KEY);
  });
  assert.equal(flagAtOpen, true);
});

test('after setup completes the wizard never opens by itself', async () => {
  const state = fakeState();
  assert.equal(isSetupCompleted(state), false);
  await markSetupCompleted(state);
  assert.equal(isSetupCompleted(state), true);
  assert.equal(state.data.get(SETUP_COMPLETED_KEY), true);
  let opened = 0;
  assert.equal(await openWizardOnFirstRun(state, () => opened++), false);
  assert.equal(opened, 0);
});

test('Gatekeeper-shaped failures are recognised on a Mac only', () => {
  assert.equal(looksLikeGatekeeperBlock('darwin', { code: 'EACCES' }), true);
  assert.equal(looksLikeGatekeeperBlock('darwin', { code: 'EPERM' }), true);
  assert.equal(looksLikeGatekeeperBlock('darwin', { signal: 'SIGKILL' }), true);
  assert.equal(looksLikeGatekeeperBlock('darwin', { message: '"jobs-core" cannot be opened because the developer cannot be verified' }), true);
  assert.equal(looksLikeGatekeeperBlock('darwin', { code: 'ENOENT', message: 'spawn jobs-core ENOENT' }), false);
  assert.equal(looksLikeGatekeeperBlock('win32', { code: 'EACCES' }), false);
  assert.equal(looksLikeGatekeeperBlock('linux', { signal: 'SIGKILL' }), false);
});

test('the Gatekeeper message promises no silent change', () => {
  assert.match(GATEKEEPER_MESSAGE, /Nothing was changed/);
  assert.match(GATEKEEPER_MESSAGE, /walkthrough/);
});
