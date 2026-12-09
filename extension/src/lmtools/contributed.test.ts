// Live mode never registers a tool the installed manifest does not contribute (VS Code would refuse it, and half a
// registration is worse than none). The skipped names are kept so the start-up note can say which need the VSIX rebuilt.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolRegistrar } from './contributed.js';

const IMPL = { invoke: async () => undefined } as never;

test('17.8: a tool the manifest contributes is registered; one it does not is skipped and named', { timeout: 10_000 }, () => {
  const registered: string[] = [];
  const reg = toolRegistrar(new Set(['jobs_a']), (name) => (registered.push(name), { dispose: () => undefined }));
  reg.register('jobs_a', IMPL);
  const skipped = reg.register('jobs_new', IMPL);
  assert.deepEqual(registered, ['jobs_a']);
  assert.equal(typeof skipped.dispose, 'function', 'a no-op disposable, so callers need no branch');
  assert.deepEqual(reg.skipped(), ['jobs_new']);
});

test('17.8: with no manifest to ask (a test host), every tool registers', { timeout: 10_000 }, () => {
  const registered: string[] = [];
  const reg = toolRegistrar(undefined, (name) => (registered.push(name), { dispose: () => undefined }));
  reg.register('jobs_any', IMPL);
  assert.deepEqual(registered, ['jobs_any']);
  assert.deepEqual(reg.skipped(), []);
});
