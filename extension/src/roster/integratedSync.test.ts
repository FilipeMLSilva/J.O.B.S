// F4 (fall ruling 1, option A): an own agent picked in a step (the Agents screen, the configurator) is "integrated": the blanket mirror keeps it visible. The pick is
// written the way the screen writes it (setRepoPick -> serializeMap into the map file), then the map-changed signal runs the production wiring (wireIntegratedSync).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RosterEngine, type RosterHost, type RosterSidecar } from './engine.js';
import { FakeFs, FakeSettings, fakePaths, posixJoin } from './fakePorts.js';
import { BlanketManager, PUT_ON, type BlanketState } from './manager.js';
import { EMPTY_MAP, integratedAgents, isShippedAgentName, parseMap, serializeMap, setAgent } from './map.js';
import { setRepoPick } from './slotWrites.js';
import { wireIntegratedSync } from './refresh.js';

const NOW = '2026-11-24T10:00:00Z';

async function rig(initial = serializeMap(setAgent(EMPTY_MAP, 'acme/web', 'dev', 'default', 'node', NOW))) {
  const file = { text: initial as string | undefined };
  const fs = new FakeFs();
  fs.writeFile('/home/u/.copilot/agents/jobs-dev.agent.md', 'dev');
  fs.writeFile('/home/u/.copilot/agents/alpha.agent.md', 'alpha');
  fs.writeFile('/home/u/.copilot/agents/beta.agent.md', 'beta');
  const state = { value: 'unasked' as BlanketState };
  let engine: RosterEngine | undefined;
  const manager = new BlanketManager({
    settings: new FakeSettings(),
    fs,
    paths: fakePaths(),
    join: posixJoin,
    userAgentsDir: '/home/u/.copilot/agents',
    detect: () => ({ agents: ['alpha', 'beta'], skills: 2, instructions: 1, hooks: 0, mcpServers: [] }),
    getState: () => state.value,
    setState: async (s) => void (state.value = s),
    integrated: () => engine?.integrated() ?? [],
    isExposed: () => false,
    modal: async () => PUT_ON,
    info: () => undefined,
    warn: () => undefined,
    now: () => NOW,
    log: () => undefined,
  });
  const host: RosterHost = {
    homeDir: () => '/home/u',
    now: () => NOW,
    repos: () => [],
    readMap: () => file.text,
    writeMap: async (t) => void (file.text = t),
    fs: new FakeFs(),
    info: () => undefined,
    warn: () => undefined,
    blanket: () => manager.view(),
    onIntegratedChanged: () => manager.integratedChanged(),
    log: () => undefined,
  };
  const sidecar = { request: async () => ({ repos: [], scan: { attributed: [], unhandled: [] } }) } as unknown as RosterSidecar;
  engine = new RosterEngine(host, sidecar);
  const listeners = new Set<() => void>();
  const off = wireIntegratedSync((fn) => (listeners.add(fn), () => listeners.delete(fn)), () => engine, () => manager, () => undefined);
  const signal = async (): Promise<void> => {
    for (const fn of [...listeners]) fn();
    await new Promise((resolve) => setImmediate(resolve));
  };
  await manager.onStart();
  return { file, fs, engine, manager, signal, off, listeners };
}
const pick = (text: string | undefined, agent: string, repo = 'acme/web', slot = 'review'): string => {
  return serializeMap(setRepoPick(parseMap(text).map, repo, slot, 'agent', agent));
};

test('F4: an own agent picked on the Agents screen, then the map-changed signal: integrated() names it and the mirror keeps it', async () => {
  const r = await rig();
  assert.deepEqual(r.engine.integrated(), []);
  assert.deepEqual(r.fs.readdir('/home/u/.jobs/agents'), ['jobs-dev.agent.md']);
  r.file.text = pick(r.file.text, 'alpha'); // the screen's writeMap: straight to the file
  assert.deepEqual(r.engine.integrated(), [], 'the engine has not read it yet');
  await r.signal();
  assert.deepEqual(r.engine.integrated(), ['alpha']);
  assert.deepEqual(r.fs.readdir('/home/u/.jobs/agents'), ['alpha.agent.md', 'jobs-dev.agent.md'], 'the mirror was asked to sync');
  r.off();
  assert.equal(r.listeners.size, 0, 'unsubscribed');
});

test('F4: a shipped agent picked in a step is not integrated; a legacy yours entry still counts', async () => {
  const r = await rig();
  for (const shipped of ['dev', 'jobs-planner', 'Default', 'aws-iac']) {
    r.file.text = pick(r.file.text, shipped);
    await r.signal();
    assert.deepEqual(r.engine.integrated(), [], shipped);
    assert.ok(isShippedAgentName(shipped));
  }
  const legacy = setAgent(EMPTY_MAP, 'acme/old', 'beta', 'yours', 's', NOW);
  assert.deepEqual(integratedAgents(legacy), ['beta']);
  r.file.text = serializeMap(legacy);
  await r.signal();
  assert.deepEqual(r.fs.readdir('/home/u/.jobs/agents'), ['beta.agent.md', 'jobs-dev.agent.md']);
});

// Bug 4: the Mechanism view's roster row names the agent picked on the Agents screen (a slot pick) as the person's own, by the same rule as `integratedAgents`.
import fs from 'node:fs';
import path from 'node:path';
import { rosterRowOf, type MapEntry } from './map.js';

const entryOf = (over: Partial<MapEntry>): MapEntry => ({ agent: 'dev', source: 'default', signature: 'node+npm', mappedAt: NOW, fallback: true, ...over });

test('rosterRowOf: a slot-only own pick is yours; a shipped pick stays the default; an old yours entry is unchanged', () => {
  assert.deepEqual(rosterRowOf(entryOf({ slots: { development: { agent: 'alpha' } } })), { agent: 'alpha', source: 'yours' });
  assert.deepEqual(rosterRowOf(entryOf({ slots: { development: { agent: 'dev' }, plan: { model: 'm' } } })), { agent: 'dev', source: 'default' });
  assert.deepEqual(rosterRowOf(entryOf({ source: 'yours', agent: 'beta' })), { agent: 'beta', source: 'yours' });
  assert.deepEqual(rosterRowOf(entryOf({ slots: { plan: { agent: 'zed' }, tests: { agent: 'alpha' } } })), { agent: 'alpha, zed', source: 'yours' });
  assert.deepEqual(rosterRowOf(entryOf({})), { agent: 'dev', source: 'default' });
});

test('the Mechanism roster rows are built with rosterRowOf (not the legacy agent/source fields)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'register.ts'), 'utf8');
  assert.match(src, /\.map\(\(\[repo, e\]\) => \(\{ repo, \.\.\.rosterRowOf\(e\) \}\)\)/);
});
