// The REGISTERED `jobs.refreshAgentCheckBaselines` handler, driven through `registerAgentChecks` against a stand-in `vscode`
// with a fake `showWarningMessage` modal. Before: only `refreshBaselinesAfterConfirm` was tested, not the shell that shows the modal and spends the credits.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

type Handler = (...a: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const warnings: { msg: string; opts: unknown; items: unknown[] }[] = [];
const infos: string[] = [];
let modalAnswer: string | undefined;
const fake: Record<string, unknown> = {
  commands: { registerCommand: (id: string, h: Handler) => (handlers.set(id, h), { dispose() {} }), executeCommand: async (id: string, ...a: unknown[]) => handlers.get(id)?.(...a) },
  window: {
    showWarningMessage: async (msg: string, opts: unknown, ...items: unknown[]) => (warnings.push({ msg, opts, items }), modalAnswer),
    showInformationMessage: async (m: string) => void infos.push(m),
  },
  workspace: { getConfiguration: () => ({ get: () => undefined }) },
};
const stub = new Proxy(fake, { get: (t, k) => (k in t ? t[k as string] : class {}) });

let modelCalls = 0;
let servicesUp = true;
const fakeServices = {
  provider: { requestCompletion: async () => ((modelCalls += 1), { text: '{}' }) },
  book: { get: () => undefined, last: () => undefined },
};
const mod = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = mod._load;
mod._load = (request, ...rest) => {
  if (request === 'vscode') return stub;
  const loaded = realLoad.call(Module, request, ...rest);
  if (/models[\/]register(\.js)?$/.test(request)) return { ...(loaded as object), getModelServices: () => (servicesUp ? fakeServices : undefined) };
  return loaded;
};

const EXT = join(__dirname, '..', '..');

async function boot(): Promise<{ storage: string; traces: string[] }> {
  const { registerAgentChecks, REFRESH_BASELINES_COMMAND } = await import('./runnerVscode.js');
  const { STORE_FILE } = await import('./store.js');
  handlers.clear();
  warnings.length = 0;
  infos.length = 0;
  modelCalls = 0;
  servicesUp = true;
  const storage = mkdtempSync(join(tmpdir(), 'jobs-refresh-'));
  const traces: string[] = [];
  registerAgentChecks({ extensionPath: EXT, storagePath: storage, agentsDir: join(EXT, 'agents'), secretScan: async () => false, trace: (l) => void traces.push(l) });
  assert.ok(handlers.has(REFRESH_BASELINES_COMMAND), 'the command is registered');
  assert.equal(REFRESH_BASELINES_COMMAND, 'jobs.refreshAgentCheckBaselines');
  assert.equal(existsSync(join(storage, STORE_FILE)), false);
  return { storage, traces };
}

test('jobs.refreshAgentCheckBaselines: the modal comes first; Cancel makes 0 model calls and stores nothing', { timeout: 30_000 }, async () => {
  const { storage } = await boot();
  const { STORE_FILE } = await import('./store.js');
  try {
    modalAnswer = undefined; // the person dismisses the modal
    await handlers.get('jobs.refreshAgentCheckBaselines')!('planning');
    assert.equal(warnings.length, 1, 'one modal');
    assert.deepEqual(warnings[0]!.opts, { modal: true });
    assert.deepEqual(warnings[0]!.items, ['Run']);
    assert.match(warnings[0]!.msg, /model calls, about \d+ input tokens/);
    assert.equal(modelCalls, 0, 'no model call on cancel');
    assert.equal(existsSync(join(storage, STORE_FILE)), false, 'nothing stored');
    assert.match(infos.join('\n'), /Cancelled: nothing was run and nothing was spent/);
  } finally {
    rmSync(storage, { recursive: true, force: true });
  }
});

test('jobs.refreshAgentCheckBaselines: Run proceeds to the model after the modal', { timeout: 30_000 }, async () => {
  const { storage, traces } = await boot();
  try {
    modalAnswer = 'Run';
    await handlers.get('jobs.refreshAgentCheckBaselines')!('planning');
    assert.equal(warnings.length, 1, 'the modal was shown first');
    assert.ok(modelCalls > 0, 'the spend happened after Run');
    assert.match(traces.join('\n'), /\[jobs-agentchecks\] .*Baseline: planning/);
  } finally {
    rmSync(storage, { recursive: true, force: true });
  }
});

test('jobs.refreshAgentCheckBaselines: model services not up means no modal and no spend', { timeout: 30_000 }, async () => {
  const { storage } = await boot();
  try {
    servicesUp = false;
    await handlers.get('jobs.refreshAgentCheckBaselines')!();
    assert.equal(modelCalls, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!.msg, /model services are not up yet/);
  } finally {
    rmSync(storage, { recursive: true, force: true });
  }
});
