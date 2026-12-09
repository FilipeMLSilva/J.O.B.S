import assert from 'node:assert/strict';
import test from 'node:test';
import { contextParams, routeParams } from './contextParams.js';

test('contextParams sends jobs.context.maxChars as maxContextChars, and an explicit 0 (no cap) too', () => {
  assert.deepEqual(contextParams(() => 48000), { maxContextChars: 48000 });
  assert.deepEqual(contextParams(() => 0), { maxContextChars: 0 });
});

test('contextParams sends nothing for an absent or unusable setting, so the sidecar default applies', () => {
  assert.deepEqual(contextParams(), {});
  assert.deepEqual(contextParams(() => undefined), {});
  assert.deepEqual(contextParams(() => -5), {});
  assert.deepEqual(contextParams(() => Number.NaN), {});
});

test('routeParams sends the repos with jobs.repo as the default and the search roots; nothing without repos', () => {
  const repos = [{ name: 'acme/api', pathPrefixes: ['api/'], dependsOn: ['acme/lib'] }, { name: 'acme/lib' }];
  assert.deepEqual(routeParams(() => ({ repos, defaultRepo: ' acme/api ', searchRoots: ['/work'] })), {
    routeConfig: { repos, defaultRepo: 'acme/api' },
    searchRoots: ['/work'],
  });
  assert.deepEqual(routeParams(() => ({ repos: [], defaultRepo: 'acme/api' })), {});
  assert.deepEqual(routeParams(() => ({ repos: [{ name: ' ' }] })), {});
  assert.deepEqual(routeParams(), {});
});
