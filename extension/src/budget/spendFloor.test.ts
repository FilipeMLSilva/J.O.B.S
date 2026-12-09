//

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { ItsmActions, type ItsmTarget } from '../itsm/actions.js';
import { SpendInTextError } from '../itsm/spendGuard.js';
import { makeSnow } from '../itsm/testKit.js';
import { configureHardlines, hardlines, isFloorId, resetHardlines, FLOOR_IDS, RULE_IDS } from '../hardlines/index.js';
import { markWrite } from '../provenance/marker.js';

const SPEND = 'Remaining Budget: $41.20';
const SRC = path.resolve(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(SRC, rel), 'utf8');

function rig() {
  const made = makeSnow();
  made.fake.tables.incident = made.fake.tables.task;
  const row = (made.fake.tables.task as { sys_id: string; number: string }[])[0]!;
  const t: ItsmTarget = { number: row.number, table: 'incident', sysId: row.sys_id, title: 'x' };
  const actions = new ItsmActions({ client: () => made.snow, runId: () => 'floor-1', now: () => 0 });
  return { made, t, actions };
}

test('FLOOR: with every lifecycle step autonomous (no card, no click), spend text is still refused and nothing is written', async () => {
  const { made, t, actions } = rig();
  const before = made.fake.writes().length;
  for (const kind of ['progress', 'route-reassign', 'route-defect', 'route-answer', 'route-resolve', 'publish'] as const) {
    const { outcome } = await actions.propose({ kind, target: t, title: 't', text: SPEND, textLabel: 'text', run: async ({ text }) => (await made.snow.workNote(t.table, t.sysId, text, { runId: 'floor-1' }), { ok: true as const, message: 'sent' }) }, true);
    assert.equal(outcome?.ok, false, `${kind}: refused even when autonomous`);
  }
  assert.equal(made.fake.writes().length, before, 'nothing was sent');
});

test('FLOOR: the agent tools\' path (writeConfirmed) and the buttons\' path refuse spend in a comment, a work note, a state note and resolution notes', async () => {
  const { made, t, actions } = rig();
  const before = made.fake.writes().length;
  for (const kind of ['comment', 'work-note'] as const) assert.equal((await actions.writeConfirmed(kind, t, { text: SPEND })).ok, false, kind);
  assert.equal((await actions.writeConfirmed('resolve', t, { text: SPEND, choice: 'Solved (Permanently)' })).ok, false);
  assert.equal((await actions.writeConfirmed('set-state', t, { text: SPEND })).ok, false);
  assert.equal(made.fake.writes().length, before);
});

test('FLOOR: the ServiceNow client itself refuses spend (markWrite), whatever the caller passed', async () => {
  const { made, t } = rig();
  const before = made.fake.writes().length;
  await assert.rejects(made.snow.comment(t.table, t.sysId, SPEND, { runId: 'floor-1' }), SpendInTextError);
  await assert.rejects(made.snow.workNote(t.table, t.sysId, 'Estimate $6.40 · 16% of the $41.20 left', { runId: 'floor-1' }), SpendInTextError);
  assert.throws(() => markWrite(SPEND, 'floor-1', 'plain'), SpendInTextError);
  assert.equal(made.fake.writes().length, before);
});

test('FLOOR: the guard reads no setting: no vscode, no configuration, no environment in the guard, the marker, or the card writer\'s check', () => {
  for (const rel of ['itsm/spendGuard.ts', 'provenance/marker.ts']) {
    const code = read(rel).replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(code, /from 'vscode'|getConfiguration|process\.env|jobs\.[a-z]+\.[A-Za-z.]+/, `${rel} must not depend on a setting`);
  }
  const actions = read('itsm/actions.ts');
  const perform = actions.slice(actions.indexOf('private async perform'));
  assert.match(perform, /assertNoSpend\(\{ \[c\.textLabel \?\? 'text'\]: c\.text \}\);/, 'the lifecycle card check is in perform');
  const before = perform.slice(0, perform.indexOf('await run('));
  assert.doesNotMatch(before, /autonomous|enforce|warn/i, 'no autonomy or enforcement switch sits before the check');
});

test('FLOOR: no setting offers to loosen it: package.json has no setting about spend or budget text, and the budget enforce switch covers credit caps only', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(SRC, '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties?: Record<string, { markdownDescription?: string; description?: string }> }[] | { properties?: Record<string, unknown> } } };
  const conf = pkg.contributes.configuration;
  const props: Record<string, { markdownDescription?: string; description?: string }> = {};
  for (const c of Array.isArray(conf) ? conf : [conf]) Object.assign(props, (c as { properties?: Record<string, { markdownDescription?: string }> }).properties ?? {});
  const keys = Object.keys(props);
  assert.ok(keys.length > 50, 'the settings were read');
  // .3: asked THROUGH the hardlines registry, not by guessing at key names: no setting (its key, its allowed values, its default) can reach the floor id.
  assert.ok(isFloorId(SPEND_FLOOR_ID), 'spend-never-outward is a floor id in the registry');
  assert.deepEqual(settingsReaching(props, SPEND_FLOOR_ID), [], 'no package.json setting can reach the spend floor');
  assert.deepEqual(settingsReaching(props, 'spend-never-outward').filter((k) => k !== 'jobs.rules.warn'), []);
  const warnEnum = ((props['jobs.rules.warn'] as { items?: { enum?: string[] } }).items?.enum ?? []);
  assert.deepEqual(warnEnum as string[], [...RULE_IDS], 'jobs.rules.warn offers exactly the rule ids');
  assert.deepEqual(warnEnum.filter((id: string) => isFloorId(id)), [], 'and no floor id');
  assert.ok(!(FLOOR_IDS as readonly string[]).some((id) => (warnEnum as string[]).includes(id)));
  assert.match(props['jobs.budget.enforce']!.markdownDescription ?? '', /only affects J\.O\.B\.S's own caps/);
  // The enforce switch is read by the budget engine and its ports only, never by a writer of ticket text.
  for (const rel of ['itsm/actions.ts', 'itsm/lifecycle.ts', 'itsm/spendGuard.ts', 'provenance/marker.ts', 'jira/client.ts', 'live/allowList.ts']) assert.doesNotMatch(read(rel).replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''), /budget\.enforce|\benforce\b/i, `${rel} reads no enforce switch`);
});

const SPEND_FLOOR_ID = 'spend-never-outward';

/** The settings of a manifest that can reach `floorId`: its key names it, or it lists it as an allowed value or a default (the only ways a setting can hand an id to the registry). */
function settingsReaching(props: Record<string, unknown>, floorId: string): string[] {
  const mentions = (v: unknown): boolean => JSON.stringify(v ?? null).includes(floorId);
  return Object.entries(props)
    .filter(([key, def]) => {
      const d = (def ?? {}) as { enum?: unknown; items?: { enum?: unknown }; default?: unknown };
      return key.includes(floorId) || mentions(d.enum) || mentions(d.items?.enum) || mentions(d.default);
    })
    .map(([key]) => key);
}

test('FLOOR (registry): jobs.rules.warn with the spend floor listed, and with every value the setting offers, never turns the floor into a warning', () => {
  const lines: string[] = [];
  const pkg = JSON.parse(fs.readFileSync(path.resolve(SRC, '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { items?: { enum?: string[] } }> } | { properties: Record<string, { items?: { enum?: string[] } }> }[] } };
  const conf = pkg.contributes.configuration;
  const props = (Array.isArray(conf) ? conf[0] : conf)!.properties;
  const offered = props['jobs.rules.warn']!.items!.enum!;
  try {
    configureHardlines({ warn: () => [SPEND_FLOOR_ID, ...FLOOR_IDS, ...offered], trace: (l) => lines.push(l) });
    assert.equal(hardlines.check(SPEND_FLOOR_ID, 'spend text'), 'refuse');
    assert.equal(hardlines.warnCounts().get(SPEND_FLOOR_ID), undefined, 'never counted as warned');
    assert.ok(!hardlines.warnedRules().has(SPEND_FLOOR_ID));
    for (const id of FLOOR_IDS) assert.equal(hardlines.check(id), 'refuse', id);
  } finally {
    resetHardlines();
  }
});

test('FLOOR (registry), two-way: a setting that WOULD reach the spend floor is found; the real manifest has none', () => {
  const planted = {
    'jobs.some.noSpendCheck': { type: 'boolean', default: true },
    'jobs.some.byEnum': { type: 'array', items: { type: 'string', enum: ['consent-before-jira-write', SPEND_FLOOR_ID] } },
    'jobs.some.byDefault': { type: 'array', default: [SPEND_FLOOR_ID] },
    'jobs.some.byKey': { type: 'string' },
    'jobs.some.harmless': { type: 'string', default: 'x' },
  };
  assert.deepEqual(settingsReaching({ ...planted, [`jobs.${SPEND_FLOOR_ID}`]: { type: 'string' } }, SPEND_FLOOR_ID).sort(), ['jobs.some.byDefault', 'jobs.some.byEnum', `jobs.${SPEND_FLOOR_ID}`].sort());
  assert.deepEqual(settingsReaching({ 'jobs.some.harmless': planted['jobs.some.harmless'] }, SPEND_FLOOR_ID), []);
  const pkg = JSON.parse(fs.readFileSync(path.resolve(SRC, '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties?: Record<string, unknown> }[] | { properties?: Record<string, unknown> } } };
  const conf = pkg.contributes.configuration;
  const real: Record<string, unknown> = {};
  for (const c of Array.isArray(conf) ? conf : [conf]) Object.assign(real, c.properties ?? {});
  assert.deepEqual(settingsReaching(real, SPEND_FLOOR_ID), []);
});
