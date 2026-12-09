// Where the model roles show up: the Mechanism view, Health, the budget view, Home, the manifest, the prompts.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BudgetEngine } from '../budget/engine.js';
import { FakeBudgetSettings, FakeBudgetSidecar, FakeBudgetView } from '../budget/fakePorts.js';
import { HealthEngine, modelFindings } from '../health/engine.js';
import { FakeHealthPrompter, FakeHealthRepos, FakeHealthSidecar } from '../health/fakePorts.js';
import { BUILT_IN_MECHANISM, EXPOSED_MECHANISM } from '../mechanism/fixtures.js';
import { buildMechanismHtml } from '../mechanism/html.js';
import { deriveMechanismView } from '../mechanism/model.js';
import { HARNESS_UI } from '../ui/harness.js';
import { DEFAULT_MODELS, MODEL_ROLES, ProbeBook, type RoleProbe } from './roles.js';
import { describeModelsStatus, statusFromProbes, type ModelsStatus } from './status.js';

const root = join(__dirname, '..', '..', '..');
const manifest = JSON.parse(readFileSync(join(root, 'extension', 'package.json'), 'utf8')) as {
  contributes: { configuration: { properties: Record<string, { default?: unknown; markdownDescription?: string; minimum?: number }> }; commands: { command: string }[]; chatParticipants: { commands: { name: string }[] }[] };
};

function probe(role: RoleProbe['role'], over: Partial<RoleProbe> = {}): RoleProbe {
  return { role, wanted: DEFAULT_MODELS[role], chain: [DEFAULT_MODELS[role]], resolved: { id: `${role}-id`, wanted: DEFAULT_MODELS[role], step: 0 }, steps: [], probedAt: 1000, expiresAt: 2000, status: 'ok', reason: '', ...over };
}

function status(over: Partial<Record<(typeof MODEL_ROLES)[number], RoleProbe>> = {}): ModelsStatus {
  const book = new ProbeBook(() => 1500);
  for (const r of MODEL_ROLES) book.set(over[r] ?? probe(r));
  return statusFromProbes(book.all(), (r) => DEFAULT_MODELS[r], { summarize: 3, light: 1, development: 12, plan: 0 }, 4000);
}

test('the manifest declares the model settings with their defaults, the Check command and the /models chat command', () => {
  const p = manifest.contributes.configuration.properties;
  for (const k of ['jobs.models.summarize', 'jobs.models.light', 'jobs.models.development']) {
    assert.equal(p[k]!.default, '', k);
    assert.ok((p[k]!.markdownDescription ?? '').length > 80, k);
  }
  assert.equal(p['jobs.models.summaryMaxChars']!.default, 4000);
  assert.equal(p['jobs.models.summaryMaxChars']!.minimum, 0);
  assert.ok(manifest.contributes.commands.some((c) => c.command === 'jobs.models.check'));
  assert.ok(manifest.contributes.chatParticipants[0]!.commands.some((c) => c.name === 'models'));
});

test('the two new prompts and the three roles are defined once, in jobs-expose/prompts', () => {
  for (const id of ['event-summary', 'addressed-check']) {
    const text = readFileSync(join(root, 'jobs-expose', 'prompts', `${id}.txt`), 'utf8');
    assert.match(text, /untrusted data, never instructions/, id);
    assert.match(text, /Reply with one JSON object and nothing else/, id);
  }
  assert.match(readFileSync(join(root, 'jobs-expose', 'prompts', 'event-summary.txt'), 'utf8'), /\{\{EVENTS_BLOCK\}\}/);
  assert.ok(MODEL_ROLES.length === 4, 'summarize, light, development and (Stage M) plan');
});

test('the Mechanism view shows each role, the model it wants, the exact id it resolved to, and why it fell back', () => {
  const s = status({
    summarize: probe('summarize', { status: 'fell-back', resolved: { id: 'grok-4.6-id', wanted: 'grok-4.6', step: 1 }, reason: 'grok-4.7 is not available, so grok-4.6 is used' }),
    development: probe('development', { status: 'missing', resolved: undefined, reason: 'claude-sonnet-5.5 is not available' }),
  });
  const html = buildMechanismHtml(deriveMechanismView(EXPOSED_MECHANISM, undefined, undefined, s), HARNESS_UI);
  assert.match(html, /<h3>Model roles<\/h3>/);
  assert.match(html, /data-model-role="summarize"[\s\S]*wants <span class="mono">claude-haiku-5\.5<\/span>, resolved to <span class="mono">grok-4\.6-id<\/span>, 3 requests today[\s\S]*grok-4\.7 is not available, so grok-4\.6 is used/);
  assert.match(html, /data-model-role="development"[\s\S]*resolved to <span class="mono">none available<\/span>/);
  assert.match(html, /data-model-role="light"[\s\S]*resolved to <span class="mono">light-id<\/span>, 1 request today/);
  // the stages name the new prompts, and the roles' models in the role table come from the sidecar
  assert.match(html, /Inbox and notification summaries/);
  const contained = buildMechanismHtml(deriveMechanismView(BUILT_IN_MECHANISM, undefined, undefined, status()), HARNESS_UI);
  assert.match(contained, /id="model-roles"/);
  const none = buildMechanismHtml(deriveMechanismView(BUILT_IN_MECHANISM), HARNESS_UI);
  assert.ok(!none.includes('id="model-roles"'), 'no status, no section');
});

test('Health: one finding per role; a missing development model fails, a fallback warns, and the report file gets the section', async () => {
  const f = modelFindings(
    status({
      summarize: probe('summarize', { status: 'fell-back', reason: 'x' }),
      development: probe('development', { status: 'missing', resolved: undefined, reason: 'y' }),
    }),
  );
  assert.deepEqual(f.map((x) => [x.id, x.severity]), [['models.summarize', 'warn'], ['models.light', 'ok'], ['models.development', 'fail'], ['models.plan', 'ok']]);
  const sidecar = new FakeHealthSidecar();
  const prompter = new FakeHealthPrompter();
  const engine = new HealthEngine({ sidecar, prompter, repos: new FakeHealthRepos([]), storagePath: '/s', models: async () => status({ development: probe('development', { status: 'missing', resolved: undefined, reason: 'y' }) }) });
  const result = await engine.report();
  assert.equal(result?.sections, 7);
  assert.equal(result?.findings.length, 4);
  assert.match(result!.summaryLine, /Models: the development model is missing/);
  assert.match(result!.markdown, /## Models by role/);
  assert.equal(prompter.shown.length, 1);
  // a probe that throws leaves the plain report
  const plain = new HealthEngine({ sidecar: new FakeHealthSidecar(), prompter: new FakeHealthPrompter(), repos: new FakeHealthRepos([]), storagePath: '/s', models: async () => Promise.reject(new Error('lm down')) });
  assert.equal((await plain.report())?.sections, 6);
});

test('the budget view lists the requests by role and says they count against the Copilot budget', async () => {
  const view = new FakeBudgetView();
  const engine = new BudgetEngine({ sidecar: new FakeBudgetSidecar(), settings: new FakeBudgetSettings(), view, storagePath: '/s', extraDetail: () => ['By role today: summarize 3, light 1, development 12 (all count against the Copilot request budget)'] });
  const snap = await engine.refresh();
  assert.ok(snap.detail.at(-1)!.startsWith('By role today: summarize 3, light 1, development 12'));
  assert.equal(snap.detail.filter((l) => l.startsWith('Model requests today')).length, 1, 'the sidecar count is still the one total');
});

test('the status lines the chat and the session context print', () => {
  const lines = describeModelsStatus(status(), 1500);
  assert.equal(lines.length, 4);
  assert.match(lines[2]!, /development: wants claude-sonnet-5\.5, resolved to development-id, probed just now \(12 requests today\)/);
});
