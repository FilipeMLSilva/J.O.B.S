// A chat-made per-repo assignment (jobs_agentsAssign) written through the REAL `configuratorDeps` (lmtools/configWire.ts) against a stand-in
// `vscode`: the map file is written and an open Agents screen's listener (`onAgentsMapChanged`) is told. Before this, agentsRedraw.test.ts only read configWire.ts as text.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serializeMap } from '../roster/map.js';
import { onAgentsMapChanged } from '../wizard/agentsRedraw.js';

const settings = new Map<string, unknown>();
const fake: Record<string, unknown> = {
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
  window: {},
  lm: { selectChatModels: async () => [{ id: 'claude-haiku-5.5', name: 'Claude Haiku 5.5', family: 'claude-haiku', version: '5.5' }] },
  extensions: { getExtension: () => undefined, all: [] },
  workspace: { getConfiguration: () => ({ get: (k: string) => settings.get(k), inspect: () => undefined, update: async (k: string, v: unknown) => void settings.set(k, v) }) },
};
const stub = new Proxy(fake, { get: (t, k) => (k in t ? t[k as string] : class {}) });
const mod = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = mod._load;
mod._load = (request, ...rest) => (request === 'vscode' ? stub : realLoad.call(Module, request, ...rest));

const EXT = join(__dirname, '..', '..');

test('jobs_agentsAssign for one repo through configuratorDeps writes the roster map file and fires agentsMapChanged for an open screen', async () => {
  const { configuratorDeps } = await import('./configWire.js');
  const { SETUP_TOOLS } = await import('./setupTools.js');
  const dir = mkdtempSync(join(tmpdir(), 'jobs-configwire-'));
  let heard = 0;
  const off = onAgentsMapChanged(() => void (heard += 1));
  try {
    const pkg = JSON.parse(readFileSync(join(EXT, 'package.json'), 'utf8')) as unknown;
    const file = join(dir, 'roster-map.json');
    writeFileSync(file, serializeMap({ version: 1, repos: { 'acme/billing-svc': { agent: 'dev', source: 'default', signature: 'x', mappedAt: 't' } } }));
    const { config } = configuratorDeps({ extension: { packageJSON: pkg }, globalStorageUri: { fsPath: dir }, extensionUri: { fsPath: EXT } } as never);
    const deps = { defs: [], store: config.agents.store, secrets: { has: async () => false, capture: async () => false }, verify: async () => undefined, instructions: async () => undefined, guideline: async () => '', config, trace: () => undefined };
    const out = await SETUP_TOOLS.find((t) => t.name === 'jobs_agentsAssign')!.run({ step: 'Tests', repo: 'billing-svc', model: 'claude-haiku-5.5' }, deps as never).catch((e: Error) => `threw: ${e.message}`);
    assert.match(out, /^Saved on the Agents screen/, out);
    assert.equal(heard, 1, 'the open Agents screen was told once');
    const written = JSON.parse(readFileSync(file, 'utf8')) as { repos: Record<string, { slots?: Record<string, { model?: string }> }> };
    assert.equal(written.repos['acme/billing-svc']!.slots!.tests!.model, 'claude-haiku-5.5', 'the map file holds the pick');
  } finally {
    off();
    rmSync(dir, { recursive: true, force: true });
  }
});
