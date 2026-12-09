// The REGISTERED backlog commands, driven the way the cockpit drives them (`jobs.backlog.resolve {key}`, `jobs.backlog.writeRefined {key}`)
// against a stand-in `vscode`. M4c's tests called `refineStory({ key })` directly, an input production never sent, so a chip with no producer passed green.

import assert from 'node:assert/strict';
import Module from 'node:module';
import { test } from 'node:test';
import { PoLocalState } from '../po/actions/state.js';

type Handler = (...a: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const calls: { id: string; args: unknown[] }[] = [];
const shown: string[] = [];
const fake: Record<string, unknown> = {
  commands: {
    registerCommand: (id: string, h: Handler) => (handlers.set(id, h), { dispose() {} }),
    executeCommand: async (id: string, ...args: unknown[]) => {
      calls.push({ id, args });
      return handlers.get(id)?.(...args);
    },
  },
  window: { showInputBox: async () => undefined, showInformationMessage: async (m: string) => void shown.push(m), showWarningMessage: async (m: string) => void shown.push(m) },
  workspace: { getConfiguration: () => ({ get: (_k: string, d?: unknown) => d }) },
};
const stub = new Proxy(fake, { get: (t, k) => (k in t ? t[k as string] : class {}) });
const mod = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = mod._load;
mod._load = (request, ...rest) => (request === 'vscode' ? stub : realLoad.call(Module, request, ...rest));

const memento = () => {
  const m = new Map<string, unknown>();
  return { get: <T,>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => void m.set(k, v) };
};

async function boot(refiner: Record<string, unknown>, ws: { get: unknown; update: unknown } = memento()): Promise<ReturnType<typeof memento>> {
  const { registerBacklog } = await import('./register.js');
  handlers.clear();
  calls.length = 0;
  shown.length = 0;
  registerBacklog({ subscriptions: [], workspaceState: ws } as never, refiner as never);
  return ws as ReturnType<typeof memento>;
}

test('jobs.backlog.resolve {key} hands the key on to jobs.refineStory (a bare call has no ticket to hang the Refinement rows on)', async () => {
  await boot({ openPoSession: async () => ({ ok: true }) });
  handlers.set('jobs.refineStory', () => undefined); // the engine's command, stood in for
  const out = await handlers.get('jobs.backlog.resolve')!({ key: 'bill-14' });
  assert.deepEqual(out, { status: 'ok' });
  const refine = calls.filter((c) => c.id === 'jobs.refineStory');
  assert.equal(refine.length, 1, 'exactly one refine call');
  assert.deepEqual(refine[0]!.args, [{ key: 'BILL-14' }]);
});

test('jobs.backlog.writeRefined: Consent to write is done when the story was written, failed (with the reason) otherwise, once per call; a throwing state never fails the write', async () => {
  const ws = await boot({ writeRefined: async (k: string) => (k === 'BILL-14' ? { status: 'written', key: k } : { status: 'declined', message: 'The person declined.' }) });
  const write = handlers.get('jobs.backlog.writeRefined')!;
  assert.deepEqual(await write({ key: 'bill-14' }), { status: 'written', key: 'BILL-14' });
  const state = new PoLocalState(ws as never);
  assert.deepEqual(state.refinePhases('BILL-14').map((p) => [p.id, p.status]), [['consent', 'done']]);
  assert.deepEqual(await write({ key: 'ABC-1' }), { status: 'declined', message: 'The person declined.' });
  assert.deepEqual(state.refinePhases('ABC-1').map((p) => [p.id, p.status, p.detail]), [['consent', 'failed', 'The person declined.']]);
  assert.equal(state.activity('ABC-1').filter((a) => /Consent to write failed/.test(a.text)).length, 1);
  // a state that throws: the write's own answer still comes back
  await boot({ writeRefined: async (k: string) => ({ status: 'written', key: k }) }, { get: () => { throw new Error('memento gone'); }, update: async () => undefined });
  assert.deepEqual(await handlers.get('jobs.backlog.writeRefined')!({ key: 'ABC-2' }), { status: 'written', key: 'ABC-2' });
});
