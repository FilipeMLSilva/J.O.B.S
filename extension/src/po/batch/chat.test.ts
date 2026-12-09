// chat-first. Every Batch step is a registry action, so the chat tool (VS Code's native confirmation, then the same handler) and the panel act do the same thing; the
// confirmation carries the person's exact words and names the count and the tickets; the questions are native decisions the chat reads through `focus`; a chat answer fills the
// panel live ("Filled from chat") and a panel click is recorded and echoed. Only Copilot-native mechanisms: tools with a confirmation, no custom chat UI.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { poLmTools } from '../actions/adapters.js';
import { PoEventBus } from '../actions/bus.js';
import { PO_ACTIONS } from '../actions/actions.js';
import { toolNameOf } from '../actions/registry.js';
import type { PoEvent } from '../actions/types.js';
import { createRig } from '../create/fakes.js';
import { openItemChat } from '../create/draftChat.js';

function chat() {
  const rig = createRig();
  const events: PoEvent[] = [];
  const decisions = new Map<string, unknown>();
  // the service's decisions go to the rig's state, as in production
  const tools = poLmTools(() => rig.create);
  const tool = (id: string) => tools.find((t) => t.name === toolNameOf(id as never))!;
  const run = (id: string, input: Record<string, unknown>) => tool(id).run(input, undefined as never);
  return { rig, tool, run, events, decisions, bus: new PoEventBus() };
}

const LIST = 'Checkout button does nothing on Safari 17\nDiscount code accepted twice\nPrice shows 0,00 for bundle items';

test('every Batch step has a chat tool, and the tool is the registry entry; the six batch tools ask natively where the person\'s words or lines are involved', () => {
  const { tool } = chat();
  for (const id of ['newBatch', 'setBatchType', 'batchShared', 'dropTicket', 'standardiseBatch', 'discardBatch', 'createBatch', 'createDraft', 'answerGap']) {
    assert.ok(tool(id), id);
    assert.equal(tool(id).mode, 'po');
  }
  assert.equal(PO_ACTIONS.length, 62);
  const card = tool('newBatch').confirmation!({ text: LIST });
  assert.match(card.message, /start a batch of tickets in the first project from these 3 lines: 1\. Checkout button does nothing on Safari 17 2\. Discount code accepted twice 3\. Price shows 0,00 for bundle items Nothing goes to Jira/);
  assert.equal(tool('newBatch').needsConfirmation!({ text: LIST }), true);
  assert.equal(tool('batchShared').needsConfirmation?.({ batchId: 'Batch #1', field: 'labels' }) ?? false, false, 'a shared label is not the person\'s intent');
  assert.match(tool('createBatch').confirmation!({ batchId: 'Batch #1' }).message, /create the ready tickets of Batch #1/i);
});

test('a chat conversation: /batch starts it, the questions are native decisions the chat reads, the answer carries the person\'s words and the tickets, the panel hears each step', async () => {
  const { rig, run, tool } = chat();
  const events: PoEvent[] = [];
  // the chat's tool result for the start
  const started = await run('newBatch', { text: LIST, label: 'QA report' });
  assert.match(started, /Batch #1 is started in SHOP: 3 tickets/);
  assert.match(started, /nothing is in Jira/);
  // focus: where the batch stands, in words, with the question and how to answer it (the decision the chat reads)
  const focus = await run('focus', { key: 'Batch #1' });
  assert.match(focus, /Batch #1 is a batch in SHOP: 3 lines, 0 ready, 3 with a gap/);
  assert.match(focus, /The type is not chosen yet: ask the person once, for all/);
  assert.match(focus, /Needs your decision: What type are these 3 tickets\?.*\(applies to 3 items\)/);
  assert.match(focus, /It applies to: Ticket #1, Ticket #2, Ticket #3/);
  assert.match(focus, /Options: - Story; - Defect; - Task/);
  // the type: asked once, for all, with the person's yes
  const type = { batchId: 'Batch #1', type: 'Defect' };
  assert.equal(tool('setBatchType').needsConfirmation!(type), true);
  assert.match(await run('setBatchType', type), /3 tickets of Batch #1 are now Defect/);
  // one question for several tickets: "applies to N items"; the confirmation names the words and the tickets
  const gap = { draftId: 'Batch #1', gapId: 'where', answer: 'typed', text: 'shop-web, checkout page', items: ['Ticket #1', 'Ticket #2'] };
  const card = tool('answerGap').confirmation!(gap);
  assert.match(card.message, /answer the question "where" of Batch #1 with "shop-web, checkout page" for Ticket #1, Ticket #2/);
  assert.equal(tool('answerGap').needsConfirmation!(gap), true);
  assert.match(await run('answerGap', gap), /Answered where for 2 tickets of Batch #1: Ticket #1, Ticket #2/);
  assert.equal(rig.store.get('Ticket #1')!.defect!.where, 'shop-web, checkout page');
  assert.equal(rig.store.get('Ticket #3')!.defect?.where, undefined, 'only the tickets named');
  assert.deepEqual(rig.store.get('Ticket #1')!.batch!.fromChat, ['where'], 'the row says it was filled from chat');
  const filled = rig.events.filter((e) => e.type === 'filled-from-chat');
  assert.ok(filled.length >= 3 && filled.every((e) => e.key === 'Batch #1'), 'the panel is told, for the batch');
  events.push(...filled);
  assert.equal(filled[filled.length - 1]!.type === 'filled-from-chat' && (filled[filled.length - 1] as { area?: string }).area, 'Gaps');
});

test('a panel click is recorded in the batch\'s own history and the chat reads it through focus (nothing is pushed into Copilot)', async () => {
  const { rig, run } = chat();
  await run('newBatch', { text: LIST });
  const r = await rig.create.invoke('setBatchType', { batchId: 'Batch #1', type: 'Story' }, { origin: 'panel' });
  assert.ok(r.ok);
  assert.ok(rig.events.some((e) => e.type === 'activity' && /You set the type of Batch #1 to Story in the panel/.test(e.text)));
  const focus = await run('focus', { key: 'Batch #1' });
  assert.match(focus, /Done in the panel lately: .*You set the type of Batch #1 to Story/);
});

test('the chat cannot start a batch, answer for the person or drop a line without the person\'s exact yes', async () => {
  const { rig, tool } = chat();
  const none = await rig.create.invoke('newBatch', { text: LIST }, { origin: 'tool' });
  assert.equal(none.ok, false);
  assert.equal(rig.store.all().length, 0);
  await rig.create.invoke('newBatch', { text: LIST }, { origin: 'panel' });
  const wrong = await rig.create.invoke('answerGap', { draftId: 'Batch #1', gapId: 'why', answer: 'typed', text: 'Because.', items: ['Ticket #1'] }, { origin: 'tool', consent: { via: 'tool-confirmation', text: 'something else' } });
  assert.equal(wrong.ok, false);
  const drop = await rig.create.invoke('dropTicket', { draftId: 'Ticket #2' }, { origin: 'tool' });
  assert.equal(drop.ok, false);
  assert.equal(rig.store.get('Ticket #2')!.batch!.dropped, undefined);
  assert.ok(tool('dropTicket').needsConfirmation!({ draftId: 'Ticket #2' }));
});

test('a batch over 25 lines is refused in words by the chat\'s tool, before anything is drafted', async () => {
  const { rig, run } = chat();
  const text = Array.from({ length: 26 }, (_, i) => `Problem ${i + 1}`).join('\n');
  const out = await run('newBatch', { text });
  assert.match(out, /26 lines\. A batch holds at most 25, so nothing was drafted/);
  assert.equal(rig.store.all().length, 0);
});

test('the batch\'s chat is named "Creating - Batch #n (N)" through the existing /rename path and created once; the first message names the questions', async () => {
  const calls: string[] = [];
  let made = 0;
  const switcher = {
    focus: async (title: string, o: { create?: () => Promise<void> } = {}) => {
      calls.push(`focus ${title}`);
      if (made === 0 && o.create) {
        made += 1;
        await o.create();
      }
      return { ok: true as const };
    },
    rename: () => undefined,
  };
  const exec = async (command: string, ...args: unknown[]): Promise<void> => void calls.push(`${command} ${JSON.stringify(args[0] ?? '').slice(0, 600)}`);
  const deps = { switcher: switcher as never, exec, sleep: async () => undefined, target: () => 'chat-view' as const, trace: () => undefined };
  const title = await openItemChat('Batch #3', deps, 12);
  assert.equal(title, 'Creating - Batch #3 (12)');
  assert.ok(calls.some((c) => c.includes('"query":"/rename Creating - Batch #3 (12)"')), 'named with Copilot\'s own /rename');
  assert.ok(calls.some((c) => /jobs_poFocus tool for Batch #3.*the type once for all/.test(c)));
  await openItemChat('Batch #3', deps, 12);
  assert.equal(calls.filter((c) => c.startsWith('workbench.action.chat.newChat')).length, 1, 'created once');
});
