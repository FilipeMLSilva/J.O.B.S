// The two pipeline settings are declared in package.json, with their default and minimum, and read by the code that uses them.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sessionSource } from '../../testFixtures/sessionSource.js';
import { assertWired } from '../../testWired.js';

const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties?: Record<string, Record<string, unknown>> }[] | { properties?: Record<string, Record<string, unknown>> } } };
const sections = Array.isArray(pkg.contributes.configuration) ? pkg.contributes.configuration : [pkg.contributes.configuration];
const props: Record<string, Record<string, unknown>> = Object.assign({}, ...sections.map((s) => s.properties ?? {}));

test('D4 (8): jobs.pipeline.directLane is a boolean, default true', () => {
  const p = props['jobs.pipeline.directLane'];
  assert.ok(p, 'declared');
  assert.equal(p.type, 'boolean');
  assert.equal(p.default, true);
});

test('D4 (8): jobs.pipeline.agentsAtOnce is an integer, default 3, minimum 1', () => {
  const p = props['jobs.pipeline.agentsAtOnce'];
  assert.ok(p, 'declared');
  assert.equal(p.type, 'integer');
  assert.equal(p.default, 3);
  assert.equal(p.minimum, 1);
});

test('D4 (8): the code reads both settings (host.ts), and the conductor cap is the setting, falling back to MAX_AT_ONCE', () => {
  const host = readFileSync(join(__dirname, 'host.ts'), 'utf8');
  assertWired(host, ['getConfiguration', 'jobs.pipeline', 'directLane']);
  assert.match(host, /getConfiguration\('jobs\.pipeline'\)\.get<number>\('agentsAtOnce'\)/);
  const session = sessionSource();
  assert.match(session, /agentsAtOnce\?\.\(\)/);
});
