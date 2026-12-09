// Compact now, Stay here and Undo act on the chat that drew the button, not on the window's base session.
import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Compactor } from './compaction.js';
import { resolveCompactor } from './chatCommands.js';
import { chatTurn, makeRig, modelSummary } from './testRig.js';

async function two() {
  const base = makeRig({ windowSession: 'base' });
  const item = makeRig({ windowSession: 'item', chatKey: 'chat-1' });
  item.ask.script['context-summary'] = modelSummary('Rolling: this chat only.');
  await chatTurn(item, 'please work on ABC-1');
  await chatTurn(item, 'and then some more');
  const byChat = new Map<string, Compactor>([['chat-1', item.compactor]]);
  return { base, item, byChat };
}

test('Compact now on an item chat compacts THAT chat and leaves the base session alone', async () => {
  const { base, item, byChat } = await two();
  const r = resolveCompactor(base.compactor, byChat, { chat: 'chat-1' });
  assert.ok(r.ok);
  if (r.ok) await r.compactor.manual();
  assert.equal(item.store.get().compactions.length, 1, 'the chat was compacted');
  assert.equal(base.store.get().compactions.length, 0, 'the base session was not touched');
});

test('Stay here records the decline on that chat, not on the base (master) state', async () => {
  const { base, item, byChat } = await two();
  const r = resolveCompactor(base.compactor, byChat, { chat: 'chat-1', trigger: 'topic-shift' });
  assert.ok(r.ok);
  if (r.ok) await r.compactor.decline('topic-shift');
  assert.ok(item.store.get().declined.includes('topic-shift'));
  assert.deepEqual(base.store.get().declined, []);
});

test('a chat key that no longer resolves is refused in words, nothing is written, and the base never answers for it', async () => {
  const { base, item, byChat } = await two();
  const r = resolveCompactor(base.compactor, byChat, { chat: 'closed-chat' });
  assert.deepEqual(r, { ok: false, message: 'That chat is closed; nothing was compacted.' });
  assert.equal(item.store.get().compactions.length, 0);
  assert.equal(base.store.get().compactions.length, 0);
  assert.deepEqual(base.store.get().declined, []);
});

test('no key (the palette, an older link) goes to the base session, as before', async () => {
  const { base, byChat } = await two();
  const r = resolveCompactor(base.compactor, byChat, undefined);
  assert.ok(r.ok && r.compactor === base.compactor);
  const r2 = resolveCompactor(base.compactor, byChat, { trigger: 'topic-shift' });
  assert.ok(r2.ok && r2.compactor === base.compactor);
});

test('every button a chat draws (proposal, scope guard, /context) carries the key of the chat it was drawn for', async () => {
  const { item } = await two();
  const desc = await item.session.describe();
  for (const b of desc.buttons) assert.deepEqual(b.arguments, [{ chat: 'chat-1' }], b.title);
  const guard = await chatTurn(item, 'now ABC-9 please');
  const all = (guard.follow?.buttons ?? []).filter((b) => b.command.startsWith('jobs.context.'));
  assert.ok(all.length >= 1, 'the scope guard asked');
  for (const b of all) assert.equal((b.arguments?.[0] as { chat?: string }).chat, 'chat-1', b.title);
  const base = makeRig();
  for (const b of (await base.session.describe()).buttons) assert.equal(b.arguments, undefined, 'the base session draws unbound buttons');
});
