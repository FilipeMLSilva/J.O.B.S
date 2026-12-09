// The chat-first configurator, driven through the real entries: the LM tool's `run` and `confirmation` (SETUP_TOOLS, the same defs lmtools/register.ts
// registers), the Agents screen's own handler behind jobs_agentsAssign, and the "Configure J.O.B.S" opener. Written, not run (the 2.5.1 parallel round).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SETUP_TOOLS, SETUP_KEYS, setCardDefs, type SetupToolDeps } from './setupTools.js';
import { buildDefs, readSchemas, type SettingsStore } from '../wizard/settingsModel.js';
import type { AgentsPorts } from '../wizard/agentsCore.js';
import { SLOTS_KEY } from '../wizard/agentsCore.js';
import { EMPTY_MAP, type RosterMap } from '../roster/map.js';
import { isOpenedTitle } from '../chats/sessionState.js';
import { CONFIGURE_CHAT_TITLE, configurePrompt, openConfigureChat, type ConfigureChatPorts } from '../wizard/configureChat.js';
import { isAutonomyKey, isSecretKey, writeVerdict } from './configRules.js';
import type { ConfigPorts } from './configCatalog.js';
import type { CopilotModelProbe } from '../wizard/modelChoices.js';

const root = join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { contributes: { configuration: unknown; languageModelTools: { name: string; inputSchema: { properties: Record<string, unknown> } }[]; commands: { command: string }[] } };
const DEFS = buildDefs(pkg.contributes.configuration as never);
const tool = (name: string) => SETUP_TOOLS.find((t) => t.name === name)!;

class Store implements SettingsStore {
  values = new Map<string, unknown>();
  writes: { key: string; value: unknown }[] = [];
  read(key: string) {
    const schema = readSchemas(pkg.contributes.configuration as never)[key];
    return { value: this.values.has(key) ? this.values.get(key) : schema?.default, userSet: this.values.has(key), overridden: false };
  }
  async write(key: string, value: unknown): Promise<void> {
    this.writes.push({ key, value });
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, value);
  }
}

const MODELS: CopilotModelProbe = [
  { id: 'claude-haiku-5.5', name: 'Claude Haiku 5.5', family: 'claude-haiku', version: '5.5' },
  { id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', family: 'claude-sonnet', version: '5.5' },
];

function rig(): { deps: SetupToolDeps; store: Store; maps: RosterMap[]; reprobes: number } {
  const store = new Store();
  const maps: RosterMap[] = [];
  let map: RosterMap = { ...EMPTY_MAP, repos: { 'acme/billing-svc': { agent: 'dev', source: 'default', signature: 'x', mappedAt: 't' } } };
  const state = { reprobes: 0 };
  const agents: AgentsPorts = { store, readMap: () => map, writeMap: (m) => void (map = m, maps.push(m)), userAgents: () => ['my-reviewer'], mode: () => 'dev', extras: { copilotModels: MODELS } };
  const config: ConfigPorts = {
    agents,
    models: async () => agents.extras.copilotModels as CopilotModelProbe,
    reprobe: async () => ((state.reprobes += 1), { models: MODELS, text: `Found ${MODELS.length} Copilot models.` }),
    docs: () => [{ name: 'SETUP.md', summary: 'Setup' }],
  };
  const deps: SetupToolDeps = { defs: DEFS, store, secrets: { has: async () => false, capture: async () => false }, verify: async () => undefined, instructions: async () => undefined, guideline: async () => '', config, trace: () => undefined };
  setCardDefs(DEFS);
  return { deps, store, maps, get reprobes() { return state.reprobes; } } as never;
}

test('M6 catalogue: every jobs.* key in package.json appears, with its screen and section; the Agents state, models, mode and docs follow', async () => {
  const { deps } = rig();
  const out = await tool('jobs_configCatalog').run({}, deps);
  const keys = Object.keys(readSchemas(pkg.contributes.configuration as never)).filter((k) => k.startsWith('jobs.'));
  assert.ok(keys.length > 100, 'not vacuous');
  for (const k of keys) assert.ok(out.includes(`${k} |`), `${k} is in the catalogue`);
  assert.match(out, /jobs\.pipeline\.directLane \| Agents \/ Pipeline/);
  assert.match(out, /jobs\.jira\.url \| Settings \/ Connections/);
  assert.match(out, /Agents screen \(mode dev/);
  assert.match(out, /Copilot models \(2\): .*Claude Haiku 5\.5/);
  assert.match(out, /SETUP\.md \(Setup\)/);
  assert.match(out, /jobs\.autonomous\.skip\.pr .*AUTONOMY/);
});

test('M6 catalogue: keys and query return the full description; an autonomy switch carries its risk text', async () => {
  const { deps } = rig();
  const out = await tool('jobs_configCatalog').run({ keys: ['jobs.autonomous.skip.validation'] }, deps);
  assert.match(out, /1 matching/);
  assert.match(out, /Risk, and you are accountable for it/);
  assert.match(await tool('jobs_configCatalog').run({ query: 'protected branches' }, deps), /jobs\.git\.protectedBranches/);
  assert.match(await tool('jobs_configCatalog').run({ screen: 'Mechanism' }, deps), /Mechanism screen, Advanced section/);
});

test('M6 write scope: a setting outside the old 12-key list is saved through the approval card path and validated', async () => {
  const { deps, store } = rig();
  assert.ok(!SETUP_KEYS.includes('jobs.review.rounds'));
  assert.match(tool('jobs_setupApply').confirmation!({ key: 'jobs.review.rounds', value: 2 }).message, /Set jobs\.review\.rounds to 2\./);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.review.rounds', value: 2 }, deps), /^Saved jobs\.review\.rounds = 2/);
  assert.deepEqual(store.writes, [{ key: 'jobs.review.rounds', value: 2 }]);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.review.rounds', value: 'many' }, deps), /^Not saved/);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.nope.nothing', value: 1 }, deps), /^Refused/);
  assert.match(tool('jobs_setupApply').confirmation!({ key: 'jobs.nope.nothing', value: 1 }).message, /not a setting/);
});

test('M6 write scope: secrets and floor items are refused in code, with nothing written', async () => {
  const { deps, store } = rig();
  assert.ok(isSecretKey('jobs.secret.confluence-token') && isSecretKey('jobs.some.token') && !isSecretKey('jobs.servicenow.tokenUrl') && !isSecretKey('jobs.servicenow.userToken'));
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.secret.jira', value: 'x' }, { ...deps, defs: [...DEFS, { key: 'jobs.secret.jira', schema: { type: 'string' }, editor: 'string', title: 't', description: '', group: 'connections' }] }), /^Refused: .*holds a secret/);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.rules.warn', value: ['kill-switch'] }, deps), /^Refused: .*floor item/);
  assert.match(tool('jobs_setupApply').confirmation!({ key: 'jobs.rules.warn', value: ['kill-switch'] }).message, /floor item/);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.jira.url', value: 'ATATT3xFfGF0abcdefghijklmnopqrstuvwxyz0123456789' }, deps), /^Refused: that value looks like a secret/);
  assert.deepEqual(store.writes, []);
});

test('M6 write scope: an autonomy switch needs the explicit ask; with it the card shows the risk text; turning one off needs no ask', async () => {
  const { deps, store } = rig();
  const k = 'jobs.autonomous.skip.docs';
  assert.ok(isAutonomyKey(k) && isAutonomyKey('jobs.po.autonomy.settle') && isAutonomyKey('jobs.pipeline.directLane') === false);
  assert.match(await tool('jobs_setupApply').run({ key: k, value: true }, deps), /^Refused: .*explicitAsk/);
  assert.match(await tool('jobs_setupApply').run({ key: k, value: true, explicitAsk: true }, deps), /^Refused/, 'the words are needed too');
  assert.match(await tool('jobs_setupApply').run({ key: k, value: true, explicitAsk: 'yes', personsWords: 'x' }, deps), /^Refused/, 'only true counts');
  assert.deepEqual(store.writes, []);
  const input = { key: k, value: true, explicitAsk: true, personsWords: 'skip the docs question please' };
  const card = tool('jobs_setupApply').confirmation!(input);
  assert.match(card.title, /autonomy switch/);
  assert.match(card.message, /skip the docs question please/);
  assert.match(card.message, /Risk, and you are accountable for it/);
  assert.match(await tool('jobs_setupApply').run(input, deps), /^Saved jobs\.autonomous\.skip\.docs = true/);
  assert.match(await tool('jobs_setupApply').run({ key: k, value: false }, deps), /^Saved/);
  assert.equal(writeVerdict('jobs.review.rounds', 2, true).ok, true);
});

test('M6 jobs_agentsAssign: All repositories writes jobs.agents.slots, one repo writes the roster map, through the Agents screen handler', async () => {
  const r = rig();
  const t = tool('jobs_agentsAssign');
  assert.match(t.confirmation!({ step: 'Tests', repo: 'billing-svc', model: 'Claude Haiku 5.5' }).message, /Tests step in billing-svc/);
  assert.match(await t.run({ step: 'Tests', repo: 'billing-svc', model: 'Claude Haiku 5.5' }, r.deps), /^Saved on the Agents screen: model claude-haiku-5\.5 for tests in acme\/billing-svc/);
  assert.equal(r.maps.at(-1)!.repos['acme/billing-svc']!.slots!.tests!.model, 'claude-haiku-5.5');
  assert.deepEqual(r.store.writes, []);
  assert.match(await t.run({ step: 'Review', agent: 'my-reviewer', model: 'claude sonnet 5.5' }, r.deps), /^Saved/);
  assert.deepEqual(r.store.values.get(SLOTS_KEY), { review: { agent: 'my-reviewer', model: 'claude-sonnet-5.5' } });
  assert.match(await t.run({ step: 'Review', agent: 'Default' }, r.deps), /^Saved/);
  assert.deepEqual(r.store.values.get(SLOTS_KEY), { review: { model: 'claude-sonnet-5.5' } });
});

test('M6 jobs_agentsAssign: an unknown step, repo, model or agent is refused and writes nothing; Validation takes a model only', async () => {
  const r = rig();
  const t = tool('jobs_agentsAssign');
  assert.match(await t.run({ step: 'Cooking', model: 'x' }, r.deps), /^Refused: the step is one of/);
  assert.match(await t.run({ step: 'Tests', repo: 'ghost/repo', model: 'claude-haiku-5.5' }, r.deps), /^Refused: ghost\/repo has no roster entry/);
  assert.match(await t.run({ step: 'Tests', model: 'Opus 9' }, r.deps), /^Refused: Opus 9 is not a model/);
  assert.match(await t.run({ step: 'Tests', agent: 'nobody' }, r.deps), /^Refused: nobody is not an agent/);
  assert.match(await t.run({ step: 'Validation', agent: 'my-reviewer' }, r.deps), /^Refused: Validation/);
  assert.match(await t.run({ step: 'Tests' }, r.deps), /^Refused: give an agent/);
  assert.deepEqual(r.store.writes, []);
  assert.deepEqual(r.maps, []);
  assert.match(await t.run({ step: 'Tests', model: 'x' }, { ...r.deps, config: undefined }), /not available/);
});

test('M6 jobs_modelsReprobe asks Copilot again through the Agents screen port', async () => {
  const r = rig();
  assert.match(await tool('jobs_modelsReprobe').run({}, r.deps), /Found 2 Copilot models/);
  assert.equal(r.reprobes, 1);
});

test('M6 jobs_setupVerify with a key reads the setting back: valid, matching, or mismatching (no wizard, no model)', async () => {
  const r = rig();
  const v = tool('jobs_setupVerify');
  await tool('jobs_setupApply').run({ key: 'jobs.review.rounds', value: 2 }, r.deps);
  assert.match(await v.run({ key: 'jobs.review.rounds', value: 2 }, r.deps), /^OK jobs\.review\.rounds: reads back as 2 \(Agents screen, Pipeline\)/);
  assert.match(await v.run({ key: 'jobs.review.rounds', value: 3 }, r.deps), /^MISMATCH/);
  assert.match(await v.run({ key: 'jobs.review.rounds', value: 'many' }, r.deps), /^NOT VALID/);
  assert.match(await v.run({ key: 'jobs.nope' }, r.deps), /^NOT VALID jobs\.nope: this is not a setting/);
  assert.match(await v.run({ key: 'jobs.jira.url' }, r.deps), /^OK jobs\.jira\.url: a valid setting \(Settings screen, Connections\)/);
  assert.match(await v.run({}, r.deps), /wizard is not open/, 'without a key it is still the wizard proof run');
});

test('M6 package.json declares the new tools, the new inputs and the command; the agent lists the tools', () => {
  const byName = new Map(pkg.contributes.languageModelTools.map((t) => [t.name, t]));
  for (const n of ['jobs_configCatalog', 'jobs_agentsAssign', 'jobs_modelsReprobe']) assert.ok(byName.has(n), n);
  assert.ok('explicitAsk' in byName.get('jobs_setupApply')!.inputSchema.properties && 'personsWords' in byName.get('jobs_setupApply')!.inputSchema.properties);
  assert.ok('key' in byName.get('jobs_setupVerify')!.inputSchema.properties);
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'jobs.configureInChat'));
  const agent = readFileSync(join(root, 'agents', 'jobs-configuration.agent.md'), 'utf8');
  const tools = /^tools:\s*\[(.*)\]/m.exec(agent)![1]!;
  for (const n of ['jobsConfigCatalog', 'jobsSetupApply', 'jobsSetupVerify', 'jobsAgentsAssign', 'jobsModelsReprobe', 'jobsScaffoldAgent']) assert.ok(tools.includes(`'${n}'`), n);
  assert.match(agent, /never guess a key/);
  assert.doesNotMatch(agent, /Autonomy stays OFF/);
});

test('M6 two entry points, one agent: Configure J.O.B.S opens by the shared naming sequence, or is only focused when open; isOpenedTitle knows it', async () => {
  assert.ok(isOpenedTitle(CONFIGURE_CHAT_TITLE) && isOpenedTitle('Agentic Setup Wizard'));
  const calls: string[] = [];
  let open = false;
  const ports: ConfigureChatPorts = {
    exec: async (c, ...a) => void calls.push(`${c} ${JSON.stringify(a[0] ?? '')}`),
    commands: async () => [],
    clipboard: async () => undefined,
    toast: () => undefined,
    sleep: async () => undefined,
    trace: () => undefined,
    modeAgent: () => 'J.O.B.S Dev',
    focus: async () => open,
    submit: async (q, agent) => void calls.push(`submit ${agent} ${q.slice(0, 20)}`),
  };
  assert.deepEqual(await openConfigureChat(ports), { how: 'opened', title: 'Configure J.O.B.S' });
  assert.match(calls.join('\n'), /workbench\.action\.chat\.newChat[\s\S]*\/rename Configure J\.O\.B\.S[\s\S]*"mode":"J\.O\.B\.S Dev"/);
  open = true;
  calls.length = 0;
  assert.equal((await openConfigureChat(ports)).how, 'focused');
  assert.deepEqual(calls, []);
  assert.equal((await openConfigureChat(ports, 'turn on the direct lane')).how, 'sent');
  assert.match(configurePrompt('turn on the direct lane'), /My request: turn on the direct lane/);
  assert.match(configurePrompt(), /jobsConfigCatalog/);
});

test('M6 proficiency fixtures: structure only; every key, tool and step they name exists', () => {
  const fx = JSON.parse(readFileSync(join(root, 'test-fixtures', 'configurator', 'proficiency.json'), 'utf8')) as { cases: { id: string; kind: string; prompt: string; expect: { calls: { tool: string; key?: string; keys?: string[] }[]; writes: boolean }; gist: string[]; mustNot: string[] }[] };
  const known = new Set(Object.keys(readSchemas(pkg.contributes.configuration as never)));
  const tools = new Set(pkg.contributes.languageModelTools.map((t) => `jobs${t.name.charAt(5).toUpperCase()}${t.name.slice(6)}`));
  assert.ok(fx.cases.length >= 10);
  assert.equal(new Set(fx.cases.map((c) => c.id)).size, fx.cases.length);
  for (const c of fx.cases) {
    assert.ok(c.prompt && c.gist.length > 0 && c.mustNot.length > 0 && typeof c.expect.writes === 'boolean', c.id);
    for (const call of c.expect.calls) {
      assert.ok(tools.has(call.tool), `${c.id}: ${call.tool} is a declared tool`);
      for (const key of [...(call.key ? [call.key] : []), ...(call.keys ?? [])]) assert.ok(known.has(key), `${c.id}: ${key} is in package.json`);
    }
  }
});
