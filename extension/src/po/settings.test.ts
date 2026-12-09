// The "PO mode" Settings section and its keys; the package.json defaults equal the code's.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildSettingsHtml } from '../wizard/settingsHtml.js';
import { buildDefs, readSchemas } from '../wizard/settingsModel.js';
import { DEFAULT_PO_LIFECYCLE, DEFAULT_STALE_DAYS, lifecycleFrom, projectsFrom, staleDaysFrom } from './actions/lifecycleConfig.js';
import { DEFAULT_STALE_DAYS as TRACKER_STALE } from './tracker/jira.js';

const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { configuration: Parameters<typeof readSchemas>[0] } };
const schemas = readSchemas(pkg.contributes.configuration);
const defs = buildDefs(pkg.contributes.configuration);

const KEYS = ['jobs.po.projects', 'jobs.po.lifecycle.mode', 'jobs.po.lifecycle.labels.refineByDevs', 'jobs.po.lifecycle.labels.poCheck', 'jobs.po.lifecycle.labels.backlogReady', 'jobs.po.staleDays'];

test('the PO mode section holds the projects, the lifecycle mode, the three labels and the stale line', () => {
  for (const k of KEYS) assert.equal(defs.find((d) => d.key === k)?.group, 'po', k);
  const html = buildSettingsHtml(defs, { read: () => ({ value: undefined, userSet: false }), write: async () => undefined } as never);
  const section = /<section[^>]*id="g-po"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
  assert.match(section, /<h2 class="pg-t">PO mode<\/h2>/);
  for (const k of KEYS) assert.ok(section.includes(`data-key="${k}"`), k);
});

test('the package.json defaults equal the code (labels mode, the three labels, five days, no projects)', () => {
  assert.deepEqual(schemas['jobs.po.projects']?.default, []);
  assert.equal(schemas['jobs.po.lifecycle.mode']?.default, DEFAULT_PO_LIFECYCLE.mode);
  assert.deepEqual(schemas['jobs.po.lifecycle.mode']?.enum, ['labels', 'statuses']);
  assert.equal(schemas['jobs.po.lifecycle.labels.refineByDevs']?.default, DEFAULT_PO_LIFECYCLE.refineByDevs);
  assert.equal(schemas['jobs.po.lifecycle.labels.poCheck']?.default, DEFAULT_PO_LIFECYCLE.poCheck);
  assert.equal(schemas['jobs.po.lifecycle.labels.backlogReady']?.default, DEFAULT_PO_LIFECYCLE.backlogReady);
  assert.equal(schemas['jobs.po.staleDays']?.default, DEFAULT_STALE_DAYS);
  assert.equal(TRACKER_STALE, DEFAULT_STALE_DAYS, 'one number in the code');
  // an unset configuration reads as the defaults the package.json states
  const unset = () => undefined;
  assert.deepEqual(lifecycleFrom(unset), DEFAULT_PO_LIFECYCLE);
  assert.deepEqual(projectsFrom(unset), []);
  assert.equal(staleDaysFrom(unset), DEFAULT_STALE_DAYS);
});

test('a bad value falls back to the default; good ones are read', () => {
  const get = (m: Record<string, unknown>) => <T>(k: string): T | undefined => m[k] as T | undefined;
  assert.equal(lifecycleFrom(get({ 'lifecycle.mode': 'nonsense', 'lifecycle.labels.poCheck': 'has space' })).mode, 'labels');
  assert.equal(lifecycleFrom(get({ 'lifecycle.labels.poCheck': 'has space' })).poCheck, '', 'no PO check stage unless a label is set');
  assert.equal(lifecycleFrom(get({ 'lifecycle.labels.poCheck': 'po-check' })).poCheck, 'po-check');
  assert.deepEqual(lifecycleFrom(get({ 'lifecycle.mode': 'statuses', 'lifecycle.labels.refineByDevs': 'needs-devs' })), { ...DEFAULT_PO_LIFECYCLE, mode: 'statuses', refineByDevs: 'needs-devs' });
  assert.deepEqual(projectsFrom(get({ projects: ['shop', 'BILL', 'x', 'shop', 'bad key'] })), ['SHOP', 'BILL']);
  assert.equal(staleDaysFrom(get({ staleDays: 0 })), 5);
  assert.equal(staleDaysFrom(get({ staleDays: 10.7 })), 10);
  assert.equal(staleDaysFrom(get({ staleDays: 500 })), 90);
});
