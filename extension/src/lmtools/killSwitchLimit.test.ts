//

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { setSuspended, suspendedReason } from '../autonomy/state.js';
import { fsReaders } from '../knowledge/noticeFs.js';
import type { NoticeMemoryPort } from '../knowledge/noticeMemory.js';
import { EMPTY_MAP, type RosterMap } from '../roster/map.js';
import type { AgentsPorts } from '../wizard/agentsCore.js';
import { SLOTS_KEY } from '../wizard/agentsCore.js';
import { buildDefs, readSchemas, type SettingsStore } from '../wizard/settingsModel.js';
import type { CopilotModelProbe } from '../wizard/modelChoices.js';
import type { ConfigPorts } from './configCatalog.js';
import type { NoticePorts } from './noticeTools.js';
import { SETUP_TOOLS, setCardDefs, type SetupToolDeps } from './setupTools.js';

const root = join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { contributes: { configuration: unknown } };
const DEFS = buildDefs(pkg.contributes.configuration as never);
const tool = (name: string) => SETUP_TOOLS.find((t) => t.name === name)!;
const MODELS: CopilotModelProbe = [{ id: 'claude-haiku-5.5', name: 'Claude Haiku 5.5', family: 'claude-haiku', version: '5.5' }];

afterEach(() => setSuspended(undefined));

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

function rig() {
  const store = new Store();
  const maps: RosterMap[] = [];
  let map: RosterMap = { ...EMPTY_MAP };
  const memory = { text: undefined as string | undefined, writes: 0 };
  const memoryPort: NoticeMemoryPort = { read: () => memory.text, write: (t) => void ((memory.text = t), (memory.writes += 1)) };
  const dir = join(root, 'test-fixtures', 'notice', 'playwright-web');
  const notice: NoticePorts = { repos: () => [{ name: 'acme/web-app', path: dir }], readers: (p) => fsReaders(p), memory: memoryPort, now: () => '2026-11-24T10:00:00Z' };
  const agents: AgentsPorts = { store, readMap: () => map, writeMap: (m) => void (map = m, maps.push(m)), userAgents: () => [], mode: () => 'dev', extras: { copilotModels: MODELS } };
  const config = { agents, models: async () => MODELS, reprobe: async () => ({ models: MODELS, text: 'x' }), docs: () => [], notice } as unknown as ConfigPorts;
  const deps: SetupToolDeps = { defs: DEFS, store, secrets: { has: async () => false, capture: async () => false }, verify: async () => undefined, instructions: async () => undefined, guideline: async () => '', config, trace: () => undefined };
  setCardDefs(DEFS);
  return { deps, store, memory };
}

test('by ruling #11: jobs_setupApply, jobs_agentsAssign and jobs_noticeAnswer still run while the kill switch is on (a known limit, revisit in Winter)', async () => {
  const { deps, store, memory } = rig();
  setSuspended('the kill switch is engaged');
  assert.notEqual(suspendedReason(), undefined, 'the kill switch is on for the whole test');
  assert.ok(tool('jobs_setupApply').confirmation && tool('jobs_agentsAssign').confirmation, 'setupApply and agentsAssign sit behind an approval card');

  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.review.rounds', value: 2 }, deps), /^Saved jobs\.review\.rounds = 2/);
  assert.deepEqual(store.writes, [{ key: 'jobs.review.rounds', value: 2 }]);

  assert.match(await tool('jobs_agentsAssign').run({ step: 'Review', model: 'claude-haiku-5.5' }, deps), /^Saved on the Agents screen/);
  assert.deepEqual(store.values.get(SLOTS_KEY), { review: { model: 'claude-haiku-5.5' } });

  assert.match(await tool('jobs_noticeAnswer').run({ repo: 'acme/web-app', id: 'e2e:playwright', answer: 'notNow' }, deps), /^Recorded/);
  assert.equal(memory.writes, 1, 'the answer was recorded');
});

test('by ruling #11: the registration runs a setup tool by def.run, with no kill-switch guard in front (invokeGuarded and refusalFor are not on that path)', () => {
  const src = readFileSync(join(root, 'src', 'lmtools', 'register.ts'), 'utf8');
  const at = src.indexOf('for (const def of SETUP_TOOLS) {');
  assert.ok(at > 0, 'the registration loop exists');
  const loop = src.slice(at, at + 1400);
  assert.ok(loop.includes('await def.run(options.input, setupDeps)'), 'the loop runs def.run directly');
  assert.doesNotMatch(loop, /invokeGuarded|refusalFor|suspendedReason/);
});
