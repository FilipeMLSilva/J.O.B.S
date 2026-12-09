// M1: slot resolution (roster/slots.ts) and the map's per-repo slot picks (roster/map.ts). Table tests over ALL 17 slots (16 with an agent and a model, plus the model-only `validation`); the host wiring is pinned as text
// (host.ts imports vscode, so no test imports it) next to the real feed (`slotFeed`) it calls.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SLOT_IDS } from '../contract/types.js';
import { DEFAULT_MODELS } from '../models/roles.js';
import { FALLBACK_AGENT } from './agents.js';
import { parseMap, serializeMap, setAgent, type RosterMap } from './map.js';
import { fallbackLines, parseAllPicks, resolveSlots, slotFeed, SLOT_MODEL_ROLE, TESTING_AGENT, validationPick, validationRequest, VALIDATION_AGENT } from './slots.js';

const AGENTS = ['mine', 'repo-agent', 'all-agent'];
const MODELS = ['model-repo', 'model-all'];
const NOW = '2026-11-23T10:00:00Z';
const REPO = 'acme/app';

const mapWith = (slots: Record<string, { agent?: string; model?: string }>): RosterMap => ({ version: 1, repos: { [REPO]: { agent: 'mine', source: 'yours', signature: 'sig', mappedAt: NOW, slots } } });
const base = { repo: REPO, agents: AGENTS, models: MODELS, all: {}, map: { version: 1, repos: {} } as RosterMap };

test('the resolver covers all 18 slots', () => {
  // + testing (the Testing agent)
  assert.equal(SLOT_IDS.length, 18);
  assert.deepEqual(Object.keys(resolveSlots(base)).sort(), [...SLOT_IDS].sort());
  for (const s of SLOT_IDS) assert.ok(DEFAULT_MODELS[SLOT_MODEL_ROLE[s]], `${s} has a model role with a built-in model`);
});

// `validation` is model only (its own tests below): the agent table does not apply to it
for (const slot of SLOT_IDS.filter((s) => s !== 'validation')) {
  test(`${slot}: repo wins over All wins over the J.O.B.S default, for agent and model independently`, () => {
    const dflt = resolveSlots(base)[slot];
    // The Testing slot's built-in agent is J.O.B.S Testing
    const own = slot === 'testing' ? TESTING_AGENT : FALLBACK_AGENT;
    assert.deepEqual([dflt.agent, dflt.agentFrom, dflt.model, dflt.modelFrom], [own, 'default', DEFAULT_MODELS[SLOT_MODEL_ROLE[slot]], 'default']);
    assert.equal(dflt.fellBack, undefined);
    const all = { [slot]: { agent: 'all-agent', model: 'model-all' } };
    const onlyAll = resolveSlots({ ...base, all })[slot];
    assert.deepEqual([onlyAll.agent, onlyAll.agentFrom, onlyAll.model, onlyAll.modelFrom], ['all-agent', 'all', 'model-all', 'all']);
    // repo sets the agent only: the model still comes from All (independent)
    const agentOnly = resolveSlots({ ...base, all, map: mapWith({ [slot]: { agent: 'repo-agent' } }) })[slot];
    assert.deepEqual([agentOnly.agent, agentOnly.agentFrom, agentOnly.model, agentOnly.modelFrom], ['repo-agent', 'repo', 'model-all', 'all']);
    // repo sets the model only: the agent still comes from All
    const modelOnly = resolveSlots({ ...base, all, map: mapWith({ [slot]: { model: 'model-repo' } }) })[slot];
    // (the development slot's agent also has the map's one `agent`: `mine`)
    assert.deepEqual([modelOnly.model, modelOnly.modelFrom], ['model-repo', 'repo']);
    if (slot !== 'development') assert.deepEqual([modelOnly.agent, modelOnly.agentFrom], ['all-agent', 'all']);
    const both = resolveSlots({ ...base, all, map: mapWith({ [slot]: { agent: 'repo-agent', model: 'model-repo' } }) })[slot];
    assert.deepEqual([both.agent, both.agentFrom, both.model, both.modelFrom], ['repo-agent', 'repo', 'model-repo', 'repo']);
    assert.equal(both.fellBack, undefined);
  });

  test(`${slot}: fall-backs record why and land on the next level`, () => {
    const all = { [slot]: { agent: 'all-agent', model: 'model-all' } };
    // removed agent at repo -> All
    let r = resolveSlots({ ...base, all, map: mapWith({ [slot]: { agent: 'gone-agent' } }) })[slot];
    assert.deepEqual([r.agent, r.agentFrom], ['all-agent', 'all']);
    assert.deepEqual(r.fellBack, [{ level: 'repo', field: 'agent', wanted: 'gone-agent', reason: 'removed' }]);
    // retired stack agent at All -> default
    r = resolveSlots({ ...base, all: { [slot]: { agent: 'aws-iac' } } })[slot];
    assert.deepEqual([r.agent, r.agentFrom], [slot === 'testing' ? TESTING_AGENT : FALLBACK_AGENT, 'default']);
    assert.deepEqual(r.fellBack, [{ level: 'all', field: 'agent', wanted: 'aws-iac', reason: 'retired' }]);
    // unknown model at repo -> All
    r = resolveSlots({ ...base, all, map: mapWith({ [slot]: { model: 'nope-9' } }) })[slot];
    assert.deepEqual([r.model, r.modelFrom], ['model-all', 'all']);
    assert.deepEqual(r.fellBack, [{ level: 'repo', field: 'model', wanted: 'nope-9', reason: 'unknown-model' }]);
    // "Default" pointer at repo -> All (no fall-back recorded: a pointer is not a failure)
    r = resolveSlots({ ...base, all, map: mapWith({ [slot]: { agent: 'Default', model: 'Default' } }) })[slot];
    assert.deepEqual([r.agent, r.agentFrom, r.model, r.modelFrom], ['all-agent', 'all', 'model-all', 'all']);
    assert.equal(r.fellBack, undefined);
    // bad at both levels -> default, two records
    r = resolveSlots({ ...base, all: { [slot]: { model: 'nope-8' } }, map: mapWith({ [slot]: { model: 'nope-9' } }) })[slot];
    assert.deepEqual([r.model, r.modelFrom], [DEFAULT_MODELS[SLOT_MODEL_ROLE[slot]], 'default']);
    assert.equal(r.fellBack?.length, 2);
  });
}

test('an unreadable model list (empty or absent) does not reject a named model; an unknown repo has no repo level', () => {
  const all = { planning: { model: 'whatever' } };
  assert.equal(resolveSlots({ ...base, all, models: [] }).planning.model, 'whatever');
  assert.equal(resolveSlots({ ...base, all, models: undefined }).planning.fellBack, undefined);
  assert.equal(resolveSlots({ ...base, repo: 'other/repo', all: { planning: { model: 'model-all' } }, map: mapWith({ planning: { model: 'model-repo' } }) }).planning.modelFrom, 'all');
});

test('the repo level matches the repo name without regard to case; a J.O.B.S-set fallback entry is no pick', () => {
  assert.equal(resolveSlots({ ...base, repo: 'ACME/App', map: mapWith({ docs: { agent: 'repo-agent' } }) }).docs.agentFrom, 'repo');
  const fb: RosterMap = { version: 1, repos: { [REPO]: { agent: 'dev', source: 'default', signature: 's', mappedAt: NOW, fallback: true } } };
  assert.equal(resolveSlots({ ...base, map: fb }).development.agentFrom, 'default');
});

test('parseAllPicks keeps only known slots and string values, and never throws', () => {
  assert.deepEqual(parseAllPicks({ development: { agent: 'a', model: 3 }, bogus: { agent: 'x' }, tests: 'no' }), { development: { agent: 'a' } });
  for (const v of [undefined, null, 5, 'x', [], [1]]) assert.deepEqual(parseAllPicks(v), {});
});

// ---- b) the map

test('b) an old-shape map (one agent per repo) parses with no warning; its agent is the DEVELOPMENT slot', () => {
  const old = JSON.stringify({ version: 1, repos: { [REPO]: { agent: 'repo-agent', source: 'yours', signature: 'sig', mappedAt: NOW } } }, null, 2) + '\n';
  const p = parseMap(old);
  assert.equal(p.warning, undefined);
  assert.equal(p.map.repos[REPO]?.slots, undefined);
  const r = resolveSlots({ ...base, map: p.map });
  assert.deepEqual([r.development.agent, r.development.agentFrom], ['repo-agent', 'repo']);
  assert.equal(r.tests.agentFrom, 'default');
  assert.equal(serializeMap(p.map), old, 'an old file round-trips unchanged');
});

test('b) a retired stack agent in an old map is reported for the development slot, and falls to the default', () => {
  const m: RosterMap = { version: 1, repos: { [REPO]: { agent: 'nextjs-backend', source: 'default', signature: 's', mappedAt: NOW } } };
  const r = resolveSlots({ ...base, map: m }).development;
  assert.deepEqual([r.agent, r.agentFrom], [FALLBACK_AGENT, 'default']);
  assert.equal(r.fellBack?.[0]?.reason, 'retired');
});

test('b) the new shape round-trips byte-stable through parse and serialize; re-picking the agent keeps the slot picks', () => {
  const m = mapWith({ development: { model: 'model-repo' }, docs: { agent: 'repo-agent', model: 'model-repo' } }) /* slot ids in SLOT_IDS order: the parse is canonical */;
  const text = serializeMap(m);
  const p = parseMap(text);
  assert.equal(p.warning, undefined);
  assert.equal(serializeMap(p.map), text);
  assert.deepEqual(p.map.repos[REPO]?.slots, m.repos[REPO]?.slots);
  const again = setAgent(p.map, REPO, 'all-agent', 'yours', 'sig', NOW);
  assert.deepEqual(again.repos[REPO]?.slots, m.repos[REPO]?.slots);
});

test('b) unknown slot ids and non-string values in a stored entry are dropped without a warning', () => {
  const text = JSON.stringify({ version: 1, repos: { [REPO]: { agent: 'mine', source: 'yours', signature: 's', mappedAt: NOW, slots: { bogus: { agent: 'x' }, docs: { agent: 4, model: 'm' } } } } });
  const p = parseMap(text);
  assert.equal(p.warning, undefined);
  assert.deepEqual(p.map.repos[REPO]?.slots, { docs: { model: 'm' } });
});

// ---- c) the feed and the wiring

const sub = (agent = 'Default', repo?: string) => ({ agent, ...(repo ? { repo } : {}) });

test('c) the feed returns a non-empty pick for a repo override, and nothing for a slot that resolved to the default', () => {
  const lines: string[] = [];
  const feed = slotFeed({ runRepo: REPO, all: {}, map: mapWith({ development: { agent: 'repo-agent', model: 'model-repo' }, tests: { agent: 'mine' } }), agents: AGENTS, models: MODELS, trace: (l) => lines.push(l) });
  assert.equal(feed.agent(sub()), 'repo-agent', 'the development slot is the default for a sub-plan that names no slot');
  assert.equal(feed.model(sub()), 'model-repo');
  assert.equal(feed.agent(sub('tests')), 'mine', 'a sub-plan that names a slot reads that slot');
  assert.equal(feed.model(sub('tests')), undefined, 'no pick for the model: the Planner stands');
  assert.equal(feed.agent(sub('docs')), undefined);
  assert.deepEqual(lines, []);
});

test('c) default level: the port never carries a concrete default (a person\'s jobs.models.<role> keeps deciding "Default")', () => {
  const feed = slotFeed({ runRepo: REPO, all: {}, map: { version: 1, repos: {} }, agents: AGENTS, models: MODELS, trace: () => undefined });
  for (const s of SLOT_IDS) for (const v of [feed.model(sub(s)), feed.agent(sub(s))]) assert.ok(v === undefined || v === 'Default', `${s}: ${v}`);
  assert.notEqual(feed.model(sub()), DEFAULT_MODELS.development);
  assert.equal(resolveSlots({ ...base }).development.modelFrom, 'default', 'the resolver still reports the effective default for display');
});

test('c) a sub-plan on another repository reads that repository\'s picks', () => {
  const feed = slotFeed({ runRepo: REPO, repos: ['other/repo'], all: {}, map: { version: 1, repos: { ...mapWith({ development: { agent: 'repo-agent' } }).repos, 'other/repo': { agent: 'all-agent', source: 'yours', signature: 's', mappedAt: NOW } } }, agents: AGENTS, models: MODELS, trace: () => undefined });
  assert.equal(feed.agent(sub('Default', 'other/repo')), 'all-agent');
  assert.equal(feed.agent(sub('Default')), 'repo-agent');
});

test('c) a fallback is said ONCE per run, not once per slot read, and names the slots', () => {
  const lines: string[] = [];
  const feed = slotFeed({ runRepo: REPO, repos: [REPO], all: { docs: { agent: 'gone-all' } }, map: mapWith({ planning: { agent: 'gone-agent' }, tests: { agent: 'gone-agent' } }), agents: AGENTS, models: MODELS, trace: (l) => lines.push(l) });
  for (let i = 0; i < 5; i++) (feed.agent(sub()), feed.agent(sub('tests')), feed.model(sub()));
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.ok(lines.some((l) => /acme\/app agent pick gone-agent.*no longer one of your agents.*\(planning, tests\)/.test(l)), lines.join(' | '));
  assert.ok(lines.some((l) => /"All" agent pick gone-all/.test(l)));
  assert.equal(fallbackLines([{ repo: REPO, res: resolveSlots({ ...base }) }]).length, 0);
});

test('c) one map entry reached by two spellings logs its fallback once', () => {
  const lines: string[] = [];
  slotFeed({ runRepo: REPO, repos: [REPO, REPO.toUpperCase()], all: {}, map: mapWith({ planning: { agent: 'gone-agent' } }), agents: AGENTS, models: MODELS, trace: (l) => lines.push(l) });
  assert.equal(lines.length, 1, lines.join('\n'));
});

test('c) a repo only a sub-plan names is resolved lazily, case-insensitively, and its fallback is said once', () => {
  const lines: string[] = [];
  const map: RosterMap = { version: 1, repos: { 'other/Repo': { agent: 'all-agent', source: 'yours', signature: 's', mappedAt: NOW, slots: { docs: { agent: 'gone-agent' } } } } };
  const feed = slotFeed({ runRepo: REPO, all: {}, map, agents: AGENTS, models: MODELS, trace: (l) => lines.push(l) });
  assert.equal(feed.agent(sub('Default', 'OTHER/repo')), 'all-agent');
  assert.equal(feed.agent(sub('docs', 'other/REPO')), undefined);
  assert.equal(feed.agent(sub('docs', 'other/repo')), undefined);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0]!, /gone-agent.*\(docs\)/);
});

test('an unreadable agent list (undefined) accepts a named agent, but a retired stack default still falls back; agent names compare without regard to case', () => {
  const all = { docs: { agent: 'Some-Agent' }, tests: { agent: 'aws-iac' } };
  const r = resolveSlots({ ...base, agents: undefined, all });
  assert.deepEqual([r.docs.agent, r.docs.agentFrom, r.docs.fellBack], ['Some-Agent', 'all', undefined]);
  assert.equal(r.tests.fellBack?.[0]?.reason, 'retired');
  assert.equal(resolveSlots({ ...base, all: { docs: { agent: 'ALL-AGENT' } } }).docs.agentFrom, 'all');
  assert.equal(resolveSlots({ ...base, all: { docs: { agent: 'AWS-IAC' } } }).docs.fellBack?.[0]?.reason, 'retired');
  assert.equal(resolveSlots({ ...base, agents: [], all: { docs: { agent: 'dev' } } }).docs.fellBack, undefined, 'the built-in agents are always known');
});

test('b) re-picking the repo agent wins over a stale development slot agent; its model stays', () => {
  const m = mapWith({ development: { agent: 'repo-agent', model: 'model-repo' }, docs: { agent: 'repo-agent' } });
  const again = setAgent(m, REPO, 'all-agent', 'yours', 'sig', NOW);
  assert.deepEqual(again.repos[REPO]?.slots, { development: { model: 'model-repo' }, docs: { agent: 'repo-agent' } });
  const r = resolveSlots({ ...base, map: again }).development;
  assert.deepEqual([r.agent, r.agentFrom, r.model, r.modelFrom], ['all-agent', 'repo', 'model-repo', 'repo']);
  const onlyAgent = setAgent(mapWith({ development: { agent: 'repo-agent' } }), REPO, 'all-agent', 'yours', 'sig', NOW);
  assert.equal(onlyAgent.repos[REPO]?.slots, undefined);
  assert.equal(resolveSlots({ ...base, map: onlyAgent }).development.agent, 'all-agent');
});

test('c) host.ts builds `picks` from the feed over the repo map, the "All" setting and the roster lists; the setting is declared', () => {
  const host = readFileSync(join(__dirname, '..', 'devagent', 'pipeline', 'host.ts'), 'utf8').replace(/\r\n/g, '\n');
  // the picks block alone: from `picks: slotFeed({` to its own closing line (a later `createRlcdResolver({ ..., trace })` must not satisfy it)
  const block = /picks: slotFeed\(\{\n([\s\S]*?)\n {6}\}\),/.exec(host)?.[1];
  assert.ok(block, 'the picks: slotFeed({...}) block is in host.ts');
  assert.match(block, /runRepo: slotRunRepo,/);
  assert.match(block, /all: parseAllPicks\(vscode\.workspace\.getConfiguration\('jobs\.agents'\)\.get\('slots'\)\)/);
  assert.match(block, /map: slotMap,/);
  assert.match(block, /agents: slotAgents,/);
  assert.match(block, /models: slotModels,/);
  assert.match(block, /(^|\n)\s*trace: \(line\) => trace\(`\[jobs-roster\] \$\{line\}`\)/);
  assert.match(host, /const slotMap = parseMap\([^\n]*roster-map\.json/);
  assert.match(host, /let slotAgents: string\[\] \| undefined;\n\s*try \{\n\s*slotAgents = await slotRoster\.agents\(\)/);
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties?: Record<string, { type?: string; default?: unknown; markdownDescription?: string }> }[] | { properties?: Record<string, { type?: string; default?: unknown; markdownDescription?: string }> } } };
  const secs = Array.isArray(pkg.contributes.configuration) ? pkg.contributes.configuration : [pkg.contributes.configuration];
  const p = secs.map((s) => s.properties?.['jobs.agents.slots']).find((x) => x);
  assert.equal(p?.type, 'object');
  assert.deepEqual(p?.default, {});
  assert.ok((p?.markdownDescription ?? '').length > 40);
});


test('validation: an agent pick is ignored at every level; the model resolves repo > All > default, and falls back like the others', () => {
  const d = resolveSlots({ ...base }).validation;
  assert.deepEqual([d.agent, d.agentFrom, d.model, d.modelFrom, d.fellBack], [VALIDATION_AGENT, 'default', DEFAULT_MODELS.plan, 'default', undefined]);
  const picked = resolveSlots({ ...base, all: { validation: { agent: 'all-agent', model: 'model-all' } }, map: mapWith({ validation: { agent: 'repo-agent', model: 'model-repo' } }) }).validation;
  assert.deepEqual([picked.agent, picked.agentFrom, picked.model, picked.modelFrom, picked.fellBack], [VALIDATION_AGENT, 'default', 'model-repo', 'repo', undefined], 'the agent picks changed nothing and recorded no fall-back');
  assert.equal(resolveSlots({ ...base, all: { validation: { model: 'model-all' } }, map: mapWith({ validation: { model: 'Default' } }) }).validation.model, 'model-all');
  const bad = resolveSlots({ ...base, all: { validation: { model: 'model-all' } }, map: mapWith({ validation: { model: 'nope-9' } }) }).validation;
  assert.deepEqual([bad.model, bad.modelFrom, bad.fellBack], ['model-all', 'all', [{ level: 'repo', field: 'model', wanted: 'nope-9', reason: 'unknown-model' }]]);
});

test('validation: a sub-plan cannot read it through the feed (it names the development slot instead)', () => {
  const feed = slotFeed({ runRepo: REPO, all: {}, map: mapWith({ validation: { model: 'model-repo' }, development: { model: 'model-all' } }), agents: AGENTS, models: MODELS, trace: () => undefined });
  assert.equal(feed.model(sub('validation')), 'model-all');
});

test('validation: the pick the Self-Review call gets: a repo pick beats All; Default or none sends no model; a fallback is recorded', () => {
  assert.deepEqual(validationPick({ ...base }), { lines: [] }, 'no pick: no model');
  assert.deepEqual(validationPick({ ...base, all: { validation: { model: 'Default' } } }), { lines: [] }, 'Default: no model');
  assert.equal(validationPick({ ...base, all: { validation: { model: 'model-all' } } }).model, 'model-all');
  assert.equal(validationPick({ ...base, all: { validation: { model: 'model-all' } }, map: mapWith({ validation: { model: 'model-repo' } }) }).model, 'model-repo', 'a repo pick beats All');
  assert.equal(validationPick({ ...base, repo: undefined, all: { validation: { model: 'model-all' } }, map: mapWith({ validation: { model: 'model-repo' } }) }).model, 'model-all', 'no repo (the ad-hoc path): All');
  const fell = validationPick({ ...base, all: { validation: { model: 'model-all' } }, map: mapWith({ validation: { model: 'nope-9' }, docs: { model: 'nope-8' } }) });
  assert.equal(fell.model, 'model-all');
  assert.equal(fell.lines.length, 1, 'only the Validation slot is said');
  assert.match(fell.lines[0]!, /nope-9.*\(validation\)/);
});

test('validation: the pinned model reaches requestCompletion as the explicit pick of the person; Default sends exactly the old request; host.ts and lmtools wire it', () => {
  assert.deepEqual(validationRequest('P', 'model-repo'), { prompt: 'P', modelRole: 'plan', model: 'model-repo', modelSource: 'prompt' });
  assert.deepEqual(validationRequest('P', undefined), { prompt: 'P', modelRole: 'plan' }, 'exactly the old call');
  const routing = readFileSync(join(__dirname, '..', 'models', 'routing.ts'), 'utf8');
  assert.match(routing, /isExplicitPin\(source\)/);
  const roles = readFileSync(join(__dirname, '..', 'models', 'roles.ts'), 'utf8');
  assert.match(roles, /source === 'repo' \|\| source === 'prompt'/, "'prompt' is an explicit pin");
  const host = readFileSync(join(__dirname, '..', 'devagent', 'pipeline', 'host.ts'), 'utf8');
  assert.match(host, /requestCompletion\(validationRequest\(prompt, validation\?\.\(\)\.model\)\)/);
  assert.match(host, /buildSelfReviewer\(sidecar, join\(context\.extensionPath, 'agents'\), \(\) => \{[\s\S]*?validationPick\(\{ repo: slotRunRepo/);
  const lm = readFileSync(join(__dirname, '..', 'lmtools', 'register.ts'), 'utf8');
  assert.match(lm, /buildSelfReviewer\(sidecar, joinPath\(context\.extensionPath, 'agents'\), \(\) => validationPick\(/);
  assert.doesNotMatch(host.split('function buildTestValidator')[1]!.split('function planRoleAsk')[0]!, /validation/, 'the test validator stays on the plan role');
});
