// The Settings model rows list what Copilot has: the render with a fake probe (8 models, none, a throw, a set value Copilot does not list), the
// and "Re-probe models". `vscode`-free, like the render.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleReprobe } from './settingsCore.js';
import { MODELS_FALLBACK_HINT, normaliseModels, probeCopilotModels } from './modelChoices.js';
import { buildMechanismHtml } from '../mechanism/html.js';
import { EXPOSED_MECHANISM } from '../mechanism/fixtures.js';
import { deriveMechanismView } from '../mechanism/model.js';
import { buildSettingsHtml, esc, renderRow, type SettingsExtras } from './settingsHtml.js';
import { buildDefs, mechanismAdvancedDefs, type SettingDef, type SettingState, type SettingsStore } from './settingsModel.js';
import type { CopilotModelInfo } from './ports.js';

const def = (role: string): SettingDef => buildDefs({ properties: { [`jobs.models.${role}`]: { type: 'string', default: '', description: `The ${role} model.` } } })[0]!;

class Store implements SettingsStore {
  constructor(private readonly values: Record<string, string> = {}) {}
  read(key: string): SettingState {
    return { value: this.values[key] ?? '', userSet: key in this.values, overridden: false };
  }
  async write(): Promise<void> {}
}

const M = (id: string, name: string, family: string, version: string): CopilotModelInfo => ({ id, name, family, version });
const EIGHT: CopilotModelInfo[] = [
  M('claude-sonnet-5.5', 'Claude Sonnet 5.5', 'claude-sonnet', '5.5'),
  M('gpt-5', 'GPT 5', 'gpt', '5'),
  M('claude-haiku-5.5', 'Claude Haiku 5.5', 'claude-haiku', '5.5'),
  M('claude-haiku-4.5', 'Claude Haiku 4.5', 'claude-haiku', '4.5'),
  M('claude-opus-5.5', 'Claude Opus 5.5', 'claude-opus', '5.5'),
  M('claude-opus-4.1', 'Claude Opus 4.1', 'claude-opus', '4.1'),
  M('gemini-3', 'Gemini 3', 'gemini', '3'),
  M('gpt-4.1', 'GPT 4.1', 'gpt', '4.1'),
];

const row = (value: string, extras?: SettingsExtras): string => renderRow(def('light'), new Store(value ? { 'jobs.models.light': value } : {}).read('jobs.models.light'), undefined, extras);
const options = (html: string): string[] => [...html.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((x) => `${x[1]}|${x[2]}`);

test('8 models: a select, Default first, Other last, de-duplicated and sorted by family then version', () => {
  const html = row('', { copilotModels: normaliseModels(EIGHT) });
  assert.match(html, /<select class="pg-inp ed"/);
  assert.ok(!html.includes('data-other'), 'no segmented control');
  assert.ok(!html.includes('data-models-hint'));
  assert.deepEqual(options(html), [
    '|Default',
    'claude-haiku-4.5|Claude Haiku 4.5',
    'claude-haiku-5.5|Claude Haiku 5.5',
    'claude-opus-4.1|Claude Opus 4.1',
    'claude-opus-5.5|Claude Opus 5.5',
    'claude-sonnet-5.5|Claude Sonnet 5.5',
    'gemini-3|Gemini 3',
    'gpt-4.1|GPT 4.1',
    'gpt-5|GPT 5',
    '__other__|Other…',
  ]);
  assert.match(html, /<option value="" selected>Default/);
});

test('a set value is matched loosely and selected', () => {
  const html = row('haiku-4.5', { copilotModels: normaliseModels(EIGHT) });
  assert.match(html, /<option value="claude-haiku-4.5" selected>/);
  assert.ok(!html.includes('not listed'));
});

test('a set value that Copilot does not list stays selected and says so', () => {
  const html = row('my-private-model', { copilotModels: normaliseModels(EIGHT) });
  assert.match(html, /<option value="my-private-model" selected>my-private-model \(not listed by Copilot now\)<\/option>/);
  assert.equal(options(html).length, 11);
});

test('an empty list or a failed probe falls back to the common list with the hint', () => {
  for (const copilotModels of [[], 'failed'] as const) {
    const html = row('', { copilotModels });
    assert.ok(html.includes(`>${esc(MODELS_FALLBACK_HINT)}<`), String(copilotModels));
    assert.match(html, /<button type="button" data-val="haiku-4.5"/);
    assert.ok(!html.includes('<select class="pg-inp ed"'));
  }
  assert.equal(MODELS_FALLBACK_HINT, "Couldn't list Copilot models: showing the common ones.");
});

test('nothing probed: the common list, no hint', () => {
  const html = row('');
  assert.match(html, /data-val="haiku-4\.5"/);
  assert.ok(!html.includes('data-models-hint'));
});

test('the probe never throws: a throwing or a stuck port is "failed"', async () => {
  assert.equal(
    await probeCopilotModels({
      listModels: async () => {
        throw new Error('no host');
      },
    }),
    'failed',
  );
  assert.equal(await probeCopilotModels({ listModels: () => new Promise(() => undefined) }, 20), 'failed');
  const ok = await probeCopilotModels({ listModels: async () => [...EIGHT, M('claude-haiku-5.5', 'duplicate id', 'claude-haiku', '5.5')] });
  assert.ok(Array.isArray(ok) && ok.length === 8);
});

test('Mechanism > Advanced carries the four model rows and the Re-probe models button; the page script handles it, and the Settings page has neither (2.5.1 M3)', () => {
  const defs = ['summarize', 'light', 'development', 'plan'].map(def);
  const html = buildMechanismHtml(deriveMechanismView(EXPOSED_MECHANISM), undefined, { defs: mechanismAdvancedDefs(defs), store: new Store(), extras: { copilotModels: normaliseModels(EIGHT) } });
  assert.match(html, /data-reprobe>Re-probe models</);
  assert.match(html, /data-reprobe-result/);
  assert.match(html, /type: 'reprobe'/);
  const order = [...html.matchAll(/data-key="jobs\.models\.([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ['summarize', 'light', 'development', 'plan']);
  const settings = buildSettingsHtml(defs, new Store(), undefined, {}, { copilotModels: normaliseModels(EIGHT) });
  assert.doesNotMatch(settings, /data-reprobe>/);
  assert.doesNotMatch(settings, /data-key="jobs\.models\./);
});

test('Re-probe: the second probe returns 10 models, the page shows the 2 new ones and refreshes every model row', async () => {
  const defs = ['summarize', 'light', 'development', 'plan'].map(def);
  const first = normaliseModels(EIGHT);
  const ten = [...first, M('claude-sonnet-6', 'Claude Sonnet 6', 'claude-sonnet', '6'), M('grok-5', 'Grok 5', 'grok', '5')];
  const answers = [first, ten];
  const extras: SettingsExtras = {};
  const port = { listModels: async () => answers.shift()! };
  const a1 = await handleReprobe(defs, new Store(), extras, () => probeCopilotModels(port));
  assert.deepEqual(a1.at(-1), { type: 'reprobe', text: 'Found 8 Copilot models.' });
  const a2 = await handleReprobe(defs, new Store(), extras, () => probeCopilotModels(port));
  assert.deepEqual(a2.at(-1), { type: 'reprobe', text: 'Found 10 Copilot models, 2 new: Claude Sonnet 6, Grok 5.' });
  const rows = a2.filter((a) => a.type === 'row') as { key: string; html: string }[];
  assert.deepEqual(rows.map((r) => r.key), ['jobs.models.summarize', 'jobs.models.light', 'jobs.models.development', 'jobs.models.plan']);
  for (const r of rows) assert.ok(r.html.includes('value="claude-sonnet-6"') && r.html.includes('value="grok-5"'), r.key);
});

test('Re-probe that fails says so and the rows show the fallback hint', async () => {
  const defs = [def('light')];
  const extras: SettingsExtras = { copilotModels: normaliseModels(EIGHT) };
  const out = await handleReprobe(defs, new Store(), extras, () =>
    probeCopilotModels({
      listModels: async () => {
        throw new Error('x');
      },
    }),
  );
  assert.deepEqual(out.at(-1), { type: 'reprobe', text: MODELS_FALLBACK_HINT });
  assert.ok((out[0] as { html: string }).html.includes(esc(MODELS_FALLBACK_HINT)));
});
