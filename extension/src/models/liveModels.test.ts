// A model that appears or disappears is picked up by the next probe and the next call, with no window reload.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refreshModels } from './liveModels.js';
import { ProbeBook } from './roles.js';
import { RoutedLmProvider, type LmModelHandle } from './routing.js';

const M = {
  grok47: { id: 'grok-4.7-id', family: 'grok-4.7', name: 'Grok 4.7' },
  grok46: { id: 'grok-4.6-id', family: 'grok-4.6', name: 'Grok 4.6' },
  haiku55: { id: 'haiku55-id', family: 'claude-haiku-5.5', name: 'Claude Haiku 5.5' },
  haiku: { id: 'haiku-id', family: 'claude-haiku-4.5', name: 'Claude Haiku 4.5' },
  sonnet: { id: 'sonnet-id', family: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
};

function rig(initial: (typeof M)[keyof typeof M][]) {
  const listed = [...initial];
  const sent: string[] = [];
  const logs: string[] = [];
  const clock = { t: 1_000_000 };
  const book = new ProbeBook(() => clock.t);
  const handle = (m: (typeof M)[keyof typeof M]): LmModelHandle => ({ ...m, send: async () => (sent.push(m.id), `from ${m.id}`) });
  const provider = new RoutedLmProvider({
    lm: { list: async () => listed.map(handle), pick: async () => undefined },
    settings: { wanted: () => undefined },
    decide: { askMissing: async () => 'stop' },
    book,
    log: (l) => logs.push(l),
    now: () => clock.t,
  });
  return { listed, sent, logs, book, provider, clock };
}

const summarize = (r: ReturnType<typeof rig>) => r.provider.requestCompletion({ prompt: 'p', modelRole: 'summarize', model: 'claude-haiku-5.5', modelSource: 'default' });

test('a model that APPEARS is used by the next call after the list changed, not after the old "missing" memory expires', async () => {
  const r = rig([M.haiku, M.sonnet]);
  await summarize(r);
  assert.equal(r.sent.at(-1), 'haiku-id', 'Haiku 5.5 is not there yet: the older Haiku');
  assert.equal(r.book.get('summarize')?.status, 'fell-back');
  assert.equal(r.book.isKnownMissing('claude-haiku-5.5'), true);

  r.listed.unshift(M.haiku55); // the entitlement arrived: vscode.lm.onDidChangeChatModels fires
  const changes = await refreshModels({ book: r.book, provider: r.provider });
  assert.deepEqual(changes, ['summarize now Claude Haiku 5.5']);
  assert.equal(r.book.get('summarize')?.status, 'ok');
  assert.equal(r.book.isKnownMissing('claude-haiku-5.5'), false);
  await summarize(r);
  assert.equal(r.sent.at(-1), 'haiku55-id', 'the new model is what the next call uses');
});

test('a model that DISAPPEARS: the probe falls back at once and says so', async () => {
  const r = rig([M.haiku55, M.haiku, M.sonnet]);
  await refreshModels({ book: r.book, provider: r.provider });
  assert.equal(r.book.get('summarize')?.resolved?.id, 'haiku55-id');
  r.listed.splice(0, 1);
  const changes = await refreshModels({ book: r.book, provider: r.provider, log: (l) => r.logs.push(l) });
  assert.deepEqual(changes, ['summarize now Claude Haiku 4.5', 'light now Claude Haiku 4.5']);
  assert.equal(r.book.get('summarize')?.status, 'fell-back');
  await summarize(r);
  assert.equal(r.sent.at(-1), 'haiku-id');
  assert.ok(r.logs.some((l) => /the model list changed: summarize now Claude Haiku 4\.5/.test(l)));
});

test('the development model going away is reported as "has no model" (a decision, never a downgrade)', async () => {
  const r = rig([M.grok47, M.haiku, M.sonnet]);
  await refreshModels({ book: r.book, provider: r.provider });
  r.listed.pop();
  const changes = await refreshModels({ book: r.book, provider: r.provider });
  assert.deepEqual(changes, ['development now has no model', 'plan now has no model'], 'the plan role falls back to Sonnet, so it loses its model with it');
});

test('nothing changed for any role: no change is reported (so no signal), and the other caches are still dropped', async () => {
  const r = rig([M.grok47, M.haiku, M.sonnet]);
  await refreshModels({ book: r.book, provider: r.provider });
  let cleared = 0;
  const changes = await refreshModels({ book: r.book, provider: r.provider, clearCaches: () => void cleared++ });
  assert.deepEqual(changes, []);
  assert.equal(cleared, 1);
});

test('a "stop" decision about a missing development model is forgotten when the list changes', async () => {
  const r = rig([M.grok47, M.haiku]);
  let asked = 0;
  const provider = new RoutedLmProvider({
    lm: { list: async () => r.listed.map((m) => ({ ...m, send: async () => 'x' })), pick: async () => undefined },
    settings: { wanted: () => undefined },
    decide: { askMissing: async () => (asked++, 'stop' as const) },
    book: r.book,
    log: () => undefined,
    now: () => r.clock.t,
  });
  const dev = () => provider.requestCompletion({ prompt: 'p', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'role' }).catch(() => 'refused');
  await dev();
  await dev();
  assert.equal(asked, 1, 'the answer is remembered');
  provider.forgetDecisions();
  await dev();
  assert.equal(asked, 2, 'asked again after the list changed');
});
