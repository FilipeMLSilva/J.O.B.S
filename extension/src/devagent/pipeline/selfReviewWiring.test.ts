// The Self-Review model pick reaches the model call, driven through the real `buildSelfReviewer` (host.ts) against a stand-in `vscode`
// and a fake routed provider. Before this, slots.test.ts only read host.ts as text. A pick sends `modelSource: 'prompt'` and that model; Default sends exactly
// `{prompt, modelRole: 'plan'}`.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { setSuspended } from '../../autonomy/state.js';

const fake: Record<string, unknown> = { commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined }, window: {}, workspace: { getConfiguration: () => ({ get: () => undefined }) } };
const stub = new Proxy(fake, { get: (t, k) => (k in t ? t[k as string] : class {}) });
const requests: Record<string, unknown>[] = [];
let up = true;
const fakeServices = {
  provider: { requestCompletion: async (r: Record<string, unknown>) => (requests.push(r), { text: 'not json' }) },
  book: { get: () => undefined, last: () => undefined },
};
const mod = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = mod._load;
mod._load = (request, ...rest) => {
  if (request === 'vscode') return stub;
  const loaded = realLoad.call(Module, request, ...rest);
  if (/models[\/]register(\.js)?$/.test(request)) return { ...(loaded as object), getModelServices: () => (up ? fakeServices : undefined) };
  return loaded;
};

afterEach(() => setSuspended(undefined));

const AGENTS = join(__dirname, '..', '..', '..', 'agents');
const sidecar = { request: async () => ({ found: false }) } as never;
const input = { key: 'ABC-1', plan: 'PLAN', criteria: ['c1'], diff: 'diff', files: ['a.ts'] };
const picked = (model: string | undefined) => () => ({ agent: 'Default', model, lines: [] }) as never;

test('Self-Review: a picked Validation model reaches requestCompletion as the explicit pin; Default sends exactly the old request', async () => {
  const { buildSelfReviewer } = await import('./host.js');
  requests.length = 0;
  await buildSelfReviewer(sidecar, AGENTS, picked('claude-haiku-5.5'))!.review(input);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.modelRole, 'plan');
  assert.equal(requests[0]!.model, 'claude-haiku-5.5');
  assert.equal(requests[0]!.modelSource, 'prompt');
  requests.length = 0;
  await buildSelfReviewer(sidecar, AGENTS, picked(undefined))!.review(input);
  assert.deepEqual(Object.keys(requests[0]!).sort(), ['modelRole', 'prompt'], 'no model, no modelSource: the old call');
  requests.length = 0;
  await buildSelfReviewer(sidecar, AGENTS)!.review(input);
  assert.deepEqual(Object.keys(requests[0]!).sort(), ['modelRole', 'prompt'], 'no validation getter at all: the old call');
});

test('Self-Review: no model services means no reviewer; the kill switch stops the call before the model', async () => {
  const { buildSelfReviewer } = await import('./host.js');
  up = false;
  assert.equal(buildSelfReviewer(sidecar, AGENTS, picked('x')), undefined);
  up = true;
  requests.length = 0;
  setSuspended('stopped');
  const r = await buildSelfReviewer(sidecar, AGENTS, picked('x'))!.review(input);
  assert.equal(r.ok, false);
  assert.equal(requests.length, 0);
});
