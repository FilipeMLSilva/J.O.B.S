// M2: the Agents screen: its rows, the yellow dot, the edits through the store and the map, the lane thresholds and the two buttons.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { deriveThresholds, STARTER_THRESHOLDS } from '../devagent/conductor/lane.js';
import { parseMap, serializeMap, type RosterMap } from '../roster/map.js';
import { agentsFixtureInput, agentsHarness, AGENTS_FIXTURE_MAP } from '../ui/harness.js';
import { handleAgentsMessage, handleAgentsMessageSafely, handleAgentsReprobe, handleAgentsReprobeSafely, inputOf, LANE_KEY, openNewAgent, SLOTS_KEY, type AgentsAnswer, type AgentsPorts, type AgentsState } from './agentsCore.js';
import { agentsBodyHtml, agentsScreenDefs, DEV_ROWS, PO_ROWS, repoDisplayName } from './agentsScreen.js';
import { handleSettingsMessage } from './settingsCore.js';
import { AGENTS_GROUPS, agentsScreenGroup, buildDefs, screenOf, type SettingState, type SettingsStore } from './settingsModel.js';

class Store implements SettingsStore {
  user = new Map<string, unknown>();
  writes: [string, unknown][] = [];
  read(key: string): SettingState {
    return { value: this.user.get(key) ?? (key === LANE_KEY || key === SLOTS_KEY ? {} : undefined), userSet: this.user.has(key), overridden: false };
  }
  async write(key: string, value: unknown): Promise<void> {
    this.writes.push([key, value]);
    if (value === undefined) this.user.delete(key);
    else this.user.set(key, value);
  }
}

function rig(map: RosterMap = AGENTS_FIXTURE_MAP): { ports: AgentsPorts; store: Store; state: AgentsState; map: () => RosterMap } {
  const store = new Store();
  let current = map;
  const ports: AgentsPorts = { store, readMap: () => current, writeMap: (m) => void (current = m), userAgents: () => ['lean-planner', 'strict-reviewer'], mode: () => 'dev', extras: { copilotModels: [{ id: 'opus-5.5', name: 'Opus 5.5' }, { id: 'haiku-4.5', name: 'Haiku 4.5' }] } };
  return { ports, store, state: { pending: new Set() }, map: () => current };
}

const page = agentsHarness();
const repoBlock = (html: string, repo: string): string => html.split(`<details class="pg-adv tgroup" data-repo="${repo}"`)[1]!.split('</details>')[0]!;

// In pipeline order, with the Testing agent's own row; the Self-Review row keeps the historical `validation` slot id
test('the screen has the five groups in order, and the Dev step rows with the corrected mapping (Checks = checker, Self-Review = the model-only validation slot, Testing = its own slot)', () => {
  assert.deepEqual(AGENTS_GROUPS.map((g) => g.id), ['agents', 'orch', 'pipeline', 'git', 'chats']);
  assert.deepEqual([...page.matchAll(/<section class="pg-panel pg-sec" id="g-([a-z]+)"/g)].map((m) => m[1]), ['agents', 'orch', 'pipeline', 'git', 'chats']);
  const slots = [...page.matchAll(/data-key="jobs\.agents\.slots\.([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(slots, ['research', 'planning', 'development', 'tests', 'testing', 'validation', 'checker', 'review', 'docs']);
  assert.equal(DEV_ROWS.length, 9);
  const validation = page.split('data-key="jobs.agents.slots.validation"')[1]!.split('<div class="set setting')[0]!;
  assert.match(validation, /<span class="pg-hint slot-fixed" data-fixed-agent title="[^"]*">J\.O\.B\.S Self-Review<\/span>/, 'the agent cell is fixed text');
  assert.deepEqual([...validation.matchAll(/<select[^>]*data-field="(agent|model)"/g)].map((m) => m[1]), ['model'], 'only the model is a select');
  assert.match(validation, /<option value="Default" selected>/);
  assert.equal(agentsScreenGroup('jobs.review.rounds'), 'orch');
  assert.equal(agentsScreenGroup('jobs.dev.allowPushAndPrWithoutAsking'), 'pipeline');
  assert.equal(agentsScreenGroup('jobs.models.plan'), undefined);
  assert.match(page, />Review rounds before push</);
  assert.match(page, />Let a learned rule decide \(Advanced\)</);
});

test('each step row offers Default plus names in an Agent select and a Model select', () => {
  const row = page.split('data-key="jobs.agents.slots.planning"')[1]!.split('<div class="set setting')[0]!;
  const selects = [...row.matchAll(/<select[^>]*data-field="(agent|model)"[^>]*>([\s\S]*?)<\/select>/g)];
  assert.deepEqual(selects.map((m) => m[1]), ['agent', 'model']);
  for (const m of selects) assert.match(m[2]!, /<option value="Default"/);
  assert.match(selects[0]![2]!, /<option value="lean-planner" selected>/, 'the pick is selected');
  assert.match(selects[1]![2]!, /Opus 5\.5/);
  assert.match(selects[0]![2]!, /J\.O\.B\.S Dev/);
});

test('PO mode shows the PO slots instead of the Dev steps', () => {
  const po = agentsHarness(undefined, agentsFixtureInput({ mode: 'po' }));
  const slots = [...po.matchAll(/data-key="jobs\.agents\.slots\.([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(slots, PO_ROWS.map((r) => r.slot));
  assert.match(po, /Showing PO steps/);
  assert.match(page, /Showing Dev steps/);
});

test('a fallback repo shows the yellow dot in its closed summary and on the picker; a repo with nothing special is one line', () => {
  const block = repoBlock(page, 'acme/widget-ui');
  const summary = /<summary>[\s\S]*?<\/summary>/.exec(block)![0];
  assert.match(summary, /class="pg-dot pg-ty" data-fellback/, 'dot in the closed summary');
  assert.match(block, /data-key="jobs\.agents\.repo\.acme\/widget-ui\.review"[\s\S]*?data-fellback/, 'dot on the picker row');
  assert.doesNotMatch(block.split('data-key="jobs.agents.repo.acme/widget-ui.tests"')[1]!.split('<div class="set')[0]!, /data-fellback/, 'a healthy override has no dot');
  assert.doesNotMatch(block, /<details/);
  assert.match(page, /data-key="jobs\.agents\.repo\.acme\/widget-api"[^>]*>[\s\S]*?uses All repos/);
  assert.doesNotMatch(page, /<details class="pg-adv tgroup" data-repo="acme\/widget-api"/, 'no group for a repo with no override');
});

test('a healthy screen renders no amber and no dot; a degraded pick adds the amber hint and its dot', () => {
  const healthy = agentsHarness(undefined, agentsFixtureInput({ all: {}, map: { version: 1, repos: { 'acme/widget-api': AGENTS_FIXTURE_MAP.repos['acme/widget-api']! } } }));
  assert.doesNotMatch(healthy, /agt-warn"/);
  assert.doesNotMatch(healthy, /data-fellback/);
  const bad = agentsBodyHtml(agentsFixtureInput({ all: { planning: { agent: 'ghost' } } }));
  assert.match(bad, /<span class="agt-warn" role="status">Warning: your agent pick ghost is no longer one of your agents/);
  assert.match(bad, /data-key="jobs\.agents\.slots\.planning"[\s\S]*?data-fellback/);
  assert.doesNotMatch(agentsBodyHtml(agentsFixtureInput()), /#[0-9a-fA-F]{6}/, 'no raw hex colour');
});

test('an All-level edit round-trips into jobs.agents.slots, and Default removes the key (a pointer is never stored)', async () => {
  const { ports, store, state } = rig();
  let a = await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'review', field: 'agent', value: 'strict-reviewer' });
  assert.deepEqual(store.writes.at(-1), [SLOTS_KEY, { review: { agent: 'strict-reviewer' } }]);
  assert.equal(a[0]!.type, 'section');
  assert.match((a[0] as { html: string }).html, /<option value="strict-reviewer" selected>/);
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'review', field: 'model', value: 'opus-5.5' });
  assert.deepEqual(store.writes.at(-1), [SLOTS_KEY, { review: { agent: 'strict-reviewer', model: 'opus-5.5' } }]);
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'review', field: 'agent', value: 'Default' });
  assert.deepEqual(store.writes.at(-1), [SLOTS_KEY, { review: { model: 'opus-5.5' } }], 'Default deletes the agent key');
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'review', field: 'model', value: 'Default' });
  assert.deepEqual(store.writes.at(-1), [SLOTS_KEY, undefined], 'nothing left: the setting itself is removed');
  assert.equal(store.user.has(SLOTS_KEY), false);
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'not-a-slot', field: 'agent', value: 'x' });
  assert.equal(store.writes.length, 4, 'an unknown slot writes nothing');
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'docs', field: 'agent', value: 'lean-planner' });
  a = await handleAgentsMessage(ports, state, { type: 'slot', op: 'reset', slot: 'docs' });
  assert.deepEqual(store.writes.at(-1), [SLOTS_KEY, undefined]);
});

test('a repo override is written through the slots object of the map, Default removes it, Add shows a pending row, Reset clears the override', async () => {
  const { ports, state, map } = rig();
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'add', repo: 'acme/widget-api', slot: 'docs' });
  assert.equal(map().repos['acme/widget-api']!.slots, undefined, 'adding a row stores nothing');
  const shown = agentsBodyHtml({ ...agentsFixtureInput(), map: map(), pending: state.pending });
  assert.match(shown, /data-key="jobs\.agents\.repo\.acme\/widget-api\.docs"/);
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', repo: 'acme/widget-api', slot: 'docs', field: 'agent', value: 'lean-planner' });
  assert.deepEqual(map().repos['acme/widget-api']!.slots, { docs: { agent: 'lean-planner' } });
  assert.equal(map().repos['acme/widget-api']!.agent, 'dev', 'the repo agent is untouched');
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', repo: 'acme/widget-api', slot: 'docs', field: 'agent', value: 'Default' });
  assert.equal(map().repos['acme/widget-api']!.slots, undefined);
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'reset', repo: 'acme/widget-ui', slot: 'review' });
  assert.deepEqual(map().repos['acme/widget-ui']!.slots, { tests: { model: 'haiku-4.5' } });
});

test('the lane thresholds: unset derives (starter values while few runs), files only overrides files, lines stay derived', () => {
  const few = [{ files: 3, lines: 40 }];
  assert.deepEqual(pickNums(deriveThresholds(few, {})), { files: STARTER_THRESHOLDS.files, lines: STARTER_THRESHOLDS.lines });
  const many = Array.from({ length: 10 }, (_, i) => ({ files: i + 1, lines: (i + 1) * 10 }));
  const derived = deriveThresholds(many, {});
  assert.deepEqual(pickNums(derived), { files: 9, lines: 90 });
  const filesOnly = deriveThresholds(many, { files: 20 });
  assert.deepEqual(pickNums(filesOnly), { files: 20, lines: 90 });
  assert.match(filesOnly.filesLabel, /set by you/);
  assert.match(filesOnly.linesLabel, /derived from 10 past runs/);
  assert.deepEqual(pickNums(deriveThresholds(few, { lines: 1000 })), { files: 8, lines: 1000 });
  assert.deepEqual(pickNums(deriveThresholds(few, { files: 0, lines: 'x' })), { files: 8, lines: 400 }, 'an invalid value is ignored');
});

const pickNums = (t: { files: number; lines: number }): { files: number; lines: number } => ({ files: t.files, lines: t.lines });

test('the lane thresholds row shows Override and Reset only when set; edits write { files?, lines? } and Reset removes the setting', async () => {
  const unset = agentsHarness(undefined, agentsFixtureInput({ lane: {} }));
  const row = (h: string): string => h.split('data-key="jobs.pipeline.laneThresholds"')[1]!.split('<div class="set setting')[0]!;
  assert.doesNotMatch(row(unset), /Override|data-lane-reset/);
  assert.match(row(unset), /8 files, 400 lines/);
  assert.match(row(page), /<span class="pg-pill pg-tb">Override<\/span>/);
  assert.match(row(page), /data-lane-reset/);
  const { ports, store, state } = rig();
  await handleAgentsMessage(ports, state, { type: 'lane', op: 'set', field: 'files', value: '12' });
  assert.deepEqual(store.writes.at(-1), [LANE_KEY, { files: 12 }]);
  await handleAgentsMessage(ports, state, { type: 'lane', op: 'set', field: 'lines', value: '300' });
  assert.deepEqual(store.writes.at(-1), [LANE_KEY, { files: 12, lines: 300 }]);
  const n = store.writes.length;
  const bad = await handleAgentsMessage(ports, state, { type: 'lane', op: 'set', field: 'lines', value: '-3' });
  assert.equal(store.writes.length, n, 'a refused number writes nothing');
  assert.equal(bad[0]!.type, 'row');
  await handleAgentsMessage(ports, state, { type: 'lane', op: 'set', field: 'files', value: '' });
  assert.deepEqual(store.writes.at(-1), [LANE_KEY, { lines: 300 }]);
  await handleAgentsMessage(ports, state, { type: 'lane', op: 'reset' });
  assert.deepEqual(store.writes.at(-1), [LANE_KEY, undefined]);
});

test('the two buttons post their message and the panel handles it; every action the screen emits has a handler in the page script', async () => {
  assert.match(page, /<button type="button" class="pg-btn pg-ghost"[^>]*data-new-agent[^>]*>New agent<\/button>/);
  assert.match(page, /<button type="button" class="pg-btn pg-ghost"[^>]*data-reprobe[^>]*>Re-probe models<\/button>/);
  assert.match(page, /t\.closest\('\[data-new-agent\]'\)\) \{ vscode\.postMessage\(\{ type: 'newAgent' \}\)/);
  assert.match(page, /vscode\.postMessage\(\{ type: 'reprobe' \}\)/);
  const { ports, state } = rig();
  assert.deepEqual(await handleAgentsMessage(ports, state, { type: 'newAgent' }), [{ type: 'newAgent' }]);
  const re = await handleAgentsReprobe(ports, state, async () => [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
  assert.deepEqual(re.map((x) => x.type), ['section', 'reprobe']);
  assert.match((re[1] as { text: string }).text, /Found 2 Copilot models/);
  const panel = readFileSync(join(__dirname, 'agentsPanel.ts'), 'utf8');
  assert.match(panel, /type === 'reprobe'/);
  assert.match(panel, /type === 'slot' \|\| type === 'lane' \|\| type === 'newAgent'/);
  assert.match(panel, /a\.type === 'newAgent'/);
  // every data-* action the screen's rows emit is bound by the script
  const acts = new Set([...page.matchAll(/ (data-(?:slot-act|slot-sel|lane-reset|lane|new-agent|reprobe))\b/g)].map((m) => m[1]!));
  assert.ok(acts.size >= 6, [...acts].join(','));
  for (const a of acts) assert.ok(page.includes(a === 'data-slot-sel' ? '[data-slot-sel]' : a === 'data-lane' ? '[data-lane]' : `[${a}]`), `${a} has a handler`);
});

test('The step rows have no New agent link (the head button opens the chat); a row-sent newAgent is still answered with its step', async () => {
  assert.doesNotMatch(page, /data-slot-act="newAgent"/);
  assert.doesNotMatch(agentsBodyHtml({ ...agentsFixtureInput(), mode: 'po' }), /data-slot-act="newAgent"/);
  const { ports, state, store } = rig();
  // the page script posts a slot message for it, and agentsCore answers newAgent with the slot, writing nothing
  assert.match(page, /const sa = t\.closest\('\[data-slot-act\]'\); if \(sa\) \{ const d = sa\.dataset; vscode\.postMessage\(\{ type: 'slot', op: d\.slotAct, slot: d\.slot/);
  assert.deepEqual(await handleAgentsMessage(ports, state, { type: 'slot', op: 'newAgent', slot: 'review' }), [{ type: 'newAgent', slot: 'review' }]);
  assert.deepEqual(await handleAgentsMessage(ports, state, { type: 'slot', op: 'newAgent', slot: 'po-propose' }), [{ type: 'newAgent', slot: 'po-propose' }]);
  assert.deepEqual(await handleAgentsMessage(ports, state, { type: 'slot', op: 'newAgent', slot: 'not-a-step' }), [], 'a step the page invented is refused');
  assert.deepEqual(await handleAgentsMessage(ports, state, { type: 'newAgent' }), [{ type: 'newAgent' }], 'the top button: the short form');
  assert.equal(store.writes.length, 0, 'opening a chat changes no setting');
  // the answer opens the chat with the ROUTING repos (jobs.routing.repos, as the jobs.newAgent command does), not the roster map's keys: the map is empty on a fresh install
  const seen: { repos: readonly string[]; action: string | undefined }[] = [];
  const deps = { repos: () => ['acme/routing-one', 'acme/routing-two'], flow: async (repos: readonly string[], action?: string) => void seen.push({ repos, action }) };
  const answers: AgentsAnswer[] = [...(await handleAgentsMessage(ports, state, { type: 'slot', op: 'newAgent', slot: 'review' })), ...(await handleAgentsMessage(ports, state, { type: 'newAgent' }))];
  for (const a of answers) if (a.type === 'newAgent') await openNewAgent(a.slot, deps);
  assert.deepEqual(seen, [{ repos: ['acme/routing-one', 'acme/routing-two'], action: 'Review' }, { repos: ['acme/routing-one', 'acme/routing-two'], action: undefined }]);
  assert.equal(Object.keys(rig().map().repos).includes('acme/routing-one'), false, 'the map holds none of them');
  const panel = readFileSync(join(__dirname, 'agentsPanel.ts'), 'utf8');
  assert.match(panel, /openNewAgent\(a\.slot, newAgentDeps\)/);
  assert.match(panel, /repos: hooks\.repos, flow: newAgentFlow/);
  assert.doesNotMatch(panel, /Object\.keys\(readMap\(\)\.repos\)/, 'the screen never lists the map as its repo pick');
});

test('Agent and Model headings sit above the step rows; a hosted repo shows project/repo with the full key in its tooltip', () => {
  const body = agentsBodyHtml(agentsFixtureInput());
  assert.match(body, /data-mode-hint>[^<]*<\/p><div class="set agt-cols"[^>]*>[\s\S]*?<span class="agt-col">Agent<\/span><span class="agt-col">Model<\/span>/);
  assert.ok(body.indexOf('data-cols') < body.indexOf('data-key="jobs.agents.slots.research"'));
  assert.equal(repoDisplayName('git.example.com/ORG/web-app'), 'ORG/web-app');
  assert.equal(repoDisplayName('acme/widget-api'), 'acme/widget-api');
  const host = 'git.example.com/ORG/web-app';
  const map: RosterMap = { version: 1, repos: { [host]: AGENTS_FIXTURE_MAP.repos['acme/widget-api']! } };
  const row = agentsBodyHtml(agentsFixtureInput({ map })).split(`data-key="jobs.agents.repo.${host}"`)[1]!.split('</div></div>')[0]!;
  assert.match(row, /<span class="mono" title="git\.example\.com\/ORG\/web-app">ORG\/web-app<\/span>/);
});

// ---- 2.5.1 M2-fix

test('A3: two quick picks (slot and lane, All and repo) are queued: both land, none is dropped', async () => {
  const { ports, store, state, map } = rig();
  // a slow store: every write yields, so overlapping read-modify-writes would lose one
  const write = store.write.bind(store);
  store.write = async (k: string, v: unknown): Promise<void> => {
    await new Promise((r) => setTimeout(r, 5));
    await write(k, v);
  };
  const slow = ports.writeMap;
  ports.writeMap = async (m) => {
    await new Promise((r) => setTimeout(r, 5));
    await slow(m);
  };
  await Promise.all([
    handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'docs', field: 'agent', value: 'lean-planner' }),
    handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'review', field: 'model', value: 'opus-5.5' }),
    handleAgentsMessage(ports, state, { type: 'lane', op: 'set', field: 'files', value: '9' }),
    handleAgentsMessage(ports, state, { type: 'lane', op: 'set', field: 'lines', value: '300' }),
    handleAgentsMessage(ports, state, { type: 'slot', op: 'set', repo: 'acme/widget-ui', slot: 'docs', field: 'agent', value: 'lean-planner' }),
    handleAgentsMessage(ports, state, { type: 'slot', op: 'set', repo: 'acme/widget-ui', slot: 'planning', field: 'model', value: 'opus-5.5' }),
  ]);
  assert.deepEqual(store.user.get(SLOTS_KEY), { docs: { agent: 'lean-planner' }, review: { model: 'opus-5.5' } });
  assert.deepEqual(store.user.get(LANE_KEY), { files: 9, lines: 300 });
  assert.deepEqual(map().repos['acme/widget-ui']!.slots, { review: { agent: 'ghost-reviewer' }, tests: { model: 'haiku-4.5' }, docs: { agent: 'lean-planner' }, planning: { model: 'opus-5.5' } });
});

test('A3: a failed write does not stop the queue', async () => {
  const { ports, store, state } = rig();
  const write = store.write.bind(store);
  let first = true;
  store.write = async (k: string, v: unknown): Promise<void> => {
    if (first) {
      first = false;
      throw new Error('disk full');
    }
    await write(k, v);
  };
  const [a, b] = await Promise.all([
    handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'docs', field: 'agent', value: 'lean-planner' }),
    handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'review', field: 'model', value: 'opus-5.5' }),
  ]);
  assert.equal(a[0]!.type, 'reprobe');
  assert.equal(b[0]!.type, 'section');
  assert.deepEqual(store.user.get(SLOTS_KEY), { review: { model: 'opus-5.5' } });
});

test('A4: __proto__, constructor and an unknown repo are refused before anything is written (add, set and reset)', async () => {
  const { ports, store, state, map } = rig();
  const before = JSON.stringify(map());
  for (const repo of ['__proto__', 'constructor', 'toString', 'acme/not-mapped']) {
    for (const m of [{ op: 'add', slot: 'docs' }, { op: 'set', slot: 'docs', field: 'agent', value: 'lean-planner' }, { op: 'reset', slot: 'review' }]) {
      assert.deepEqual(await handleAgentsMessage(ports, state, { type: 'slot', repo, ...m }), [], `${repo} ${m.op}`);
    }
  }
  assert.equal(state.pending.size, 0, 'no pending row for a stranger');
  assert.equal(JSON.stringify(map()), before, 'the map is unchanged');
  assert.equal(store.writes.length, 0);
  assert.equal(Object.hasOwn(map().repos, 'not-mapped'), false);
  assert.equal(({} as Record<string, unknown>).slots, undefined);
});

test('A5: when the model list is unreadable the note says what really happens (Default and the model already picked), not "names you type"', () => {
  const { ports, state } = rig();
  ports.extras.copilotModels = 'failed';
  const note = inputOf(ports, state).modelsNote!;
  assert.doesNotMatch(note, /type/);
  assert.match(note, /only Default and a model already picked are offered/);
});

test('A2 (panel path): an ordinary row edit answers with the Agents-screen title and group; the raw defs lose them', async () => {
  const defs = buildDefs(JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')).contributes.configuration);
  const { store } = rig();
  const msg = { type: 'edit', key: 'jobs.review.rounds', op: 'set', raw: '3' };
  const row = (await handleSettingsMessage(agentsScreenDefs(defs), store, msg)) as { html: string } | undefined;
  assert.match(row!.html, /Review rounds before push/);
  const raw = (await handleSettingsMessage(defs.filter((d) => d.key === 'jobs.review.rounds'), store, msg)) as { html: string } | undefined;
  assert.doesNotMatch(raw!.html, /Review rounds before push/, 'the raw def has the old title: the failure the fix prevents');
  const retitled = (await handleSettingsMessage(agentsScreenDefs(defs), store, { type: 'edit', key: 'jobs.localDecisions.enabled', op: 'reset' })) as { html: string } | undefined;
  assert.match(retitled!.html, /Let a learned rule decide \(Advanced\)/);
  const panel = readFileSync(join(__dirname, 'agentsPanel.ts'), 'utf8');
  assert.match(panel, /handleSettingsMessage\(agentsScreenDefs\(defs\), store, message, extras\)/, 'the panel hands the screen defs, not the raw ones');
});

test('A1: the Autonomous chip opens the Agents screen at its autonomy section; the command takes the optional section', () => {
  const panelSrc = readFileSync(join(__dirname, '..', 'cockpit', 'panel.ts'), 'utf8');
  assert.match(panelSrc, /case 'autonomous':[\s\S]{0,700}executeCommand\('jobs\.openAgents', \{ section: 'autonomy' \}\)/);
  const screen = readFileSync(join(__dirname, 'agentsPanel.ts'), 'utf8');
  assert.match(screen, /openAgentsPanel\(context: vscode\.ExtensionContext, hooks: AgentsHooks, section\?: string\)/);
  assert.match(screen, /const refreshed = hooks\.refresh\(\)/, 'the roster refresh runs as the screen opens');
  assert.match(screen, /registerCommand\('jobs\.openAgents', \(arg\?: \{ section\?: string \}\)/);
  assert.match(screen, /type: 'reveal', id: section/);
  assert.match(page, /id="autonomy"/, 'the autonomy card is on the Agents screen (what the reveal scrolls to)');
  assert.match(page, /msg\.type === 'reveal'/);
});

test('A8: a change to jobs.pipeline.laneThresholds from outside posts the lane row', () => {
  const screen = readFileSync(join(__dirname, 'agentsPanel.ts'), 'utf8');
  assert.match(screen, /e\.affectsConfiguration\(LANE_KEY\)\) void panel\.webview\.postMessage\(\{ type: 'row', key: LANE_KEY, html: laneRowHtml\(inputOf\(ports, state\)\) \}\)/);
});

test('B: the conductor reads the lane setting itself; there is no hidden registration', () => {
  const host = readFileSync(join(__dirname, '..', 'devagent', 'pipeline', 'host.ts'), 'utf8');
  assert.match(host, /deriveThresholds\(await new FileLaneHistory\(storagePath\)\.read\(\), vscode\.workspace\.getConfiguration\('jobs\.pipeline'\)\.get\('laneThresholds'\)\)/);
  for (const f of ['devagent/conductor/lane.ts', 'wizard/agentsPanel.ts']) assert.doesNotMatch(readFileSync(join(__dirname, '..', f), 'utf8'), /setLaneOverrideSource|overrideSource/, f);
  assert.deepEqual(pickNums(deriveThresholds([{ files: 1, lines: 1 }])), { files: STARTER_THRESHOLDS.files, lines: STARTER_THRESHOLDS.lines }, 'no override argument: nothing overrides');
  assert.equal(deriveThresholds([], { files: 3 }).files, 3);
});

test('C: a legacy development agent is listed on the Development row as a repo override with the older-setting note; Reset clears it only', async () => {
  const body = agentsBodyHtml(agentsFixtureInput());
  const block = repoBlock(body, 'acme/widget-old');
  assert.match(block, /data-key="jobs\.agents\.repo\.acme\/widget-old\.development"/);
  assert.match(block, /data-legacy-agent>An older setting/);
  assert.match(block, /<option value="strict-reviewer" selected>/, 'the legacy agent is the shown pick');
  assert.match(block, /data-slot-act="reset" data-slot="development" data-repo="acme\/widget-old"/);
  assert.doesNotMatch(repoBlock(body, 'acme/widget-ui'), /data-legacy-agent/, 'a J.O.B.S fallback entry is not a legacy pick');
  const { ports, state, map } = rig();
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'reset', repo: 'acme/widget-old', slot: 'development' });
  const e = map().repos['acme/widget-old']!;
  assert.deepEqual([e.fallback, e.signature, e.slots], [true, 's', undefined]);
  assert.doesNotMatch(agentsBodyHtml({ ...agentsFixtureInput(), map: map() }), /data-key="jobs\.agents\.repo\.acme\/widget-old\.development"/);
  // writing the repo's development agent clears the old one: a later Reset cannot bring it back
  const r2 = rig();
  await handleAgentsMessage(r2.ports, r2.state, { type: 'slot', op: 'set', repo: 'acme/widget-old', slot: 'development', field: 'agent', value: 'lean-planner' });
  assert.equal(r2.map().repos['acme/widget-old']!.fallback, true);
  assert.deepEqual(r2.map().repos['acme/widget-old']!.slots, { development: { agent: 'lean-planner' } });
  await handleAgentsMessage(r2.ports, r2.state, { type: 'slot', op: 'reset', repo: 'acme/widget-old', slot: 'development' });
  assert.doesNotMatch(agentsBodyHtml({ ...agentsFixtureInput(), map: r2.map() }), /data-key="jobs\.agents\.repo\.acme\/widget-old\.development"/, 'the old strict-reviewer did not come back');
});

test('D: Validation is model only: the agent field is refused at All and at a repo, the model edits normally with Default removing it', async () => {
  const { ports, store, state, map } = rig();
  assert.deepEqual(await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'validation', field: 'agent', value: 'strict-reviewer' }), []);
  assert.deepEqual(await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', repo: 'acme/widget-ui', slot: 'validation', field: 'agent', value: 'strict-reviewer' }), []);
  assert.equal(store.writes.length, 0);
  assert.equal(JSON.stringify(map()), JSON.stringify(AGENTS_FIXTURE_MAP));
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'validation', field: 'model', value: 'opus-5.5' });
  assert.deepEqual(store.writes.at(-1), [SLOTS_KEY, { validation: { model: 'opus-5.5' } }]);
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', repo: 'acme/widget-ui', slot: 'validation', field: 'model', value: 'sonnet-5.5' });
  assert.deepEqual(map().repos['acme/widget-ui']!.slots!.validation, { model: 'sonnet-5.5' });
  const body = agentsBodyHtml({ ...agentsFixtureInput(), all: { validation: { model: 'opus-5.5' } }, map: map() });
  const repoRow = body.split('data-key="jobs.agents.repo.acme/widget-ui.validation"')[1]!.split('<div class="set')[0]!;
  assert.match(repoRow, /data-fixed-agent[^>]*>J\.O\.B\.S Self-Review/);
  assert.deepEqual([...repoRow.matchAll(/data-field="(agent|model)"/g)].map((m) => m[1]), ['model']);
  const unknown = agentsBodyHtml({ ...agentsFixtureInput(), all: { validation: { model: 'ghost-model' } } });
  assert.match(unknown, /data-key="jobs\.agents\.slots\.validation"[\s\S]*?data-fellback/, 'an unknown model shows the dot');
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', slot: 'validation', field: 'model', value: 'Default' });
  assert.deepEqual(store.writes.at(-1), [SLOTS_KEY, undefined]);
});

test('D: the planner may not name validation as a sub-plan agent, and the planner prompt does not list it', () => {
  const pc = readFileSync(join(__dirname, '..', 'devagent', 'pipeline', 'planContract.ts'), 'utf8');
  assert.match(pc, /const WRITER_SLOTS: readonly string\[\] = SLOT_IDS\.filter\(\(s\) => s !== 'validation'\)/);
  assert.doesNotMatch(pc.replace(/const WRITER_SLOTS[^\n]*\n/, ''), /SLOT_IDS\.join/, 'no list of slots is built from SLOT_IDS directly');
});


test('ruling 10: jobs.dev.allowPushAndPrWithoutAsking is on Agents > Autonomy once, after the warn card and outside #autonomy', () => {
  const KEY = 'jobs.dev.allowPushAndPrWithoutAsking';
  assert.equal(agentsScreenGroup(KEY), 'pipeline');
  assert.equal(page.split(`data-key="${KEY}"`).length - 1, 1, 'drawn once');
  const start = page.indexOf('<div class="pg-warnc" id="autonomy">');
  const end = page.indexOf('data-all-off>Turn all off</button></div>', start);
  assert.ok(start > 0 && end > start, 'the warn card is there');
  const keyAt = page.indexOf(`data-key="${KEY}"`);
  assert.ok(keyAt > end, 'after the warn card (outside #autonomy: Turn all off and the count do not sweep it)');
  const card = page.slice(start, end);
  assert.ok(!card.includes(KEY));
  assert.match(card, /of 7 questions skipped/, 'the card still says of 7');
  // it is inside the Autonomy section, before the next section
  const autonomy = /<section[^>]*id="g-pipeline"[\s\S]*?<\/section>/.exec(page)?.[0] ?? '';
  assert.ok(autonomy.includes(`data-key="${KEY}"`), 'in the Autonomy section');
  // the screen's defs carry it, and the model counts: every declared key is on exactly one screen
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
  const all = buildDefs(pkg.contributes.configuration);
  assert.ok(agentsScreenDefs(all).some((d) => d.key === KEY && d.group === 'pipeline'));
  const count = (s: string): number => all.filter((d) => screenOf(d.key) === s).length;
  console.log(`screens: settings ${count('settings')}, agents ${count('agents')}, mechanism ${count('mechanism')}, declared ${all.length}`);
  assert.equal(count('mechanism') + count('agents') + count('settings'), all.length);
  assert.equal(screenOf(KEY), 'agents');
});

// ---- Keep (TODO-"Keep J.O.B.S Dev" clears the yellow dot for good; it returns only if the mapping itself changes)

const dotsOf = (html: string, repo: string): number => (repoBlock(html, repo).match(/data-fellback/g) ?? []).length;

test('R5: the row whose agent pick is gone offers "Keep <default agent>"; a healthy row, a model-only fallback and the All rows do not', () => {
  const body = agentsBodyHtml(agentsFixtureInput());
  const row = repoBlock(body, 'acme/widget-ui').split('data-key="jobs.agents.repo.acme/widget-ui.review"')[1]!.split('<div class="set')[0]!;
  assert.match(row, /<button type="button" class="pg-rst" data-slot-act="keep" data-slot="review" data-repo="acme\/widget-ui"[^>]*>Keep J\.O\.B\.S Dev<\/button>/, 'link-style like Reset, names the agent it keeps');
  assert.equal((body.match(/data-slot-act="keep"/g) ?? []).length, 1, 'only the one dot has it');
  // the label names the real default of the step: with an All pick for Review, that pick is what works the step
  const withAll = agentsBodyHtml(agentsFixtureInput({ all: { review: { agent: 'strict-reviewer' } } }));
  assert.match(withAll, /data-slot-act="keep"[^>]*>Keep strict-reviewer<\/button>/);
  // a model that Copilot does not offer is not an agent: no Keep there
  const model = agentsBodyHtml(agentsFixtureInput({ map: { version: 1, repos: { 'acme/widget-ui': { agent: 'dev', source: 'default', signature: 's', mappedAt: 'x', fallback: true, slots: { tests: { model: 'ghost-model' } } } } } }));
  assert.match(model, /data-fellback/);
  assert.doesNotMatch(model, /data-slot-act="keep"/);
});

test('R5: Keep through the webview message clears the dot, keeps the other picks, and the dot stays cleared after a refresh', async () => {
  const { ports, state, map } = rig();
  assert.equal(dotsOf(agentsBodyHtml(inputOf(ports, state)), 'acme/widget-ui'), 2, 'before: the summary dot and the row dot');
  const a = await handleAgentsMessage(ports, state, { type: 'slot', op: 'keep', repo: 'acme/widget-ui', slot: 'review' });
  assert.equal(a[0]!.type, 'section');
  assert.deepEqual(map().repos['acme/widget-ui']!.slots, { tests: { model: 'haiku-4.5' } }, 'the missing agent is gone from the map, the other pick stays');
  assert.doesNotMatch((a[0] as { html: string }).html, /data-key="jobs\.agents\.repo\.acme\/widget-ui\.review"/);
  assert.doesNotMatch((a[0] as { html: string }).html, /data-slot-act="keep"/);
  // a refresh: the screen drawn again from the saved map by a new state (what opening the screen again does), through what the disk would hold
  const onDisk = parseMap(serializeMap(map())).map;
  const reopened = agentsBodyHtml(inputOf({ ...ports, readMap: () => onDisk }, { pending: new Set() }));
  assert.equal(dotsOf(reopened, 'acme/widget-ui'), 0);
  assert.doesNotMatch(reopened, /data-slot-act="keep"/);
});

test('R5: the dot returns only if the mapping changes (a new missing agent is picked), and a stale Keep writes nothing', async () => {
  const { ports, state, map } = rig();
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'keep', repo: 'acme/widget-ui', slot: 'review' });
  const settled = map();
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'keep', repo: 'acme/widget-ui', slot: 'review' }); // a second click from a stale page
  const healthy = await handleAgentsMessage(ports, state, { type: 'slot', op: 'keep', repo: 'acme/widget-ui', slot: 'tests' }); // no agent pick there
  assert.equal(map(), settled, 'nothing written for a row with no missing agent');
  assert.equal(healthy[0]!.type, 'section');
  // a healthy agent pick is not dropped by a Keep sent for it
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', repo: 'acme/widget-ui', slot: 'docs', field: 'agent', value: 'lean-planner' });
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'keep', repo: 'acme/widget-ui', slot: 'docs' });
  assert.deepEqual(map().repos['acme/widget-ui']!.slots?.docs, { agent: 'lean-planner' });
  // the mapping changes: a pick naming an agent that is gone brings the dot (and Keep) back
  const b = await handleAgentsMessage(ports, state, { type: 'slot', op: 'set', repo: 'acme/widget-ui', slot: 'review', field: 'agent', value: 'another-ghost' });
  assert.ok(dotsOf((b[0] as { html: string }).html, 'acme/widget-ui') > 0);
  assert.match((b[0] as { html: string }).html, /data-slot-act="keep" data-slot="review" data-repo="acme\/widget-ui"/);
  // refused like every other repo message
  assert.deepEqual(await handleAgentsMessage(ports, state, { type: 'slot', op: 'keep', repo: '__proto__', slot: 'review' }), []);
  assert.deepEqual(await handleAgentsMessage(ports, state, { type: 'slot', op: 'keep', slot: 'review' }), [], 'no repo: nothing to keep');
  assert.deepEqual(await handleAgentsMessage(ports, state, { type: 'slot', op: 'keep', repo: 'acme/widget-ui', slot: 'not-a-step' }), []);
});

test('R5: a repo whose legacy one agent is a retired stack default shows Keep, and Keep clears it', async () => {
  const legacy: RosterMap = { version: 1, repos: { 'acme/old-stack': { agent: 'aws-iac', source: 'default', signature: 's', mappedAt: 'x' } } };
  const { ports, state, map } = rig(legacy);
  assert.match(agentsBodyHtml(inputOf(ports, state)), /data-slot-act="keep" data-slot="development" data-repo="acme\/old-stack"[^>]*>Keep J\.O\.B\.S Dev</);
  await handleAgentsMessage(ports, state, { type: 'slot', op: 'keep', repo: 'acme/old-stack', slot: 'development' });
  assert.equal(map().repos['acme/old-stack']!.fallback, true);
  assert.doesNotMatch(agentsBodyHtml(inputOf(ports, { pending: new Set() })), /data-fellback/);
});

test('R5: the page script already posts every slot-act with its slot and repo, so Keep needs no new handler there; the panel routes slot messages to agentsCore', () => {
  assert.match(page, /const sa = t\.closest\('\[data-slot-act\]'\); if \(sa\) \{ const d = sa\.dataset; vscode\.postMessage\(\{ type: 'slot', op: d\.slotAct, slot: d\.slot, repo: d\.repo/);
  const panel = readFileSync(join(__dirname, 'agentsPanel.ts'), 'utf8');
  assert.match(panel, /type === 'slot' \|\| type === 'lane' \|\| type === 'newAgent'/);
});

test('F3 #14: the panel\'s entry points never reject: a refused map write and a failing probe become a notice with the reason', async () => {
  const { ports, state } = rig();
  const locked: AgentsPorts = { ...ports, writeMap: () => { throw new Error('EPERM: roster-map.json is locked'); } };
  const a = await handleAgentsMessageSafely(locked, state, { type: 'slot', op: 'keep', repo: 'acme/widget-ui', slot: 'review' });
  assert.equal(a[0]!.type, 'reprobe');
  assert.match((a[0] as { text: string }).text, /EPERM: roster-map\.json is locked/);
  const r = await handleAgentsReprobeSafely(ports, state, async () => { throw new Error('Copilot is not signed in'); });
  assert.match((r[0] as { text: string }).text, /Copilot is not signed in/);
  assert.deepEqual((await handleAgentsMessageSafely(ports, state, { type: 'slot', op: 'keep', repo: 'acme/widget-ui', slot: 'review' }))[0]!.type, 'section', 'the normal path is unchanged');
});
