// chat-first. Every Create step is a registry action, so the chat tool (VS Code's native confirmation, then the same handler) and the panel act do the
// same thing; a chat action says it filled something so the panel opens the draft (with no "Filled from chat" tag on the Create page); a panel click is recorded in the draft's own history and the
// chat reads it through the `focus` tool (nothing is pushed into Copilot). Only Copilot-native mechanisms: tools with a confirmation, no custom chat UI.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { poLmTools } from '../actions/adapters.js';
import { PO_ACTIONS } from '../actions/actions.js';
import { toolNameOf } from '../actions/registry.js';
import { createRig } from './fakes.js';

function chat() {
  const rig = createRig();
  const tools = poLmTools(() => rig.create);
  const tool = (id: string) => tools.find((t) => t.name === toolNameOf(id as never))!;
  const run = (id: string, input: Record<string, unknown>) => tool(id).run(input, undefined as never);
  return { rig, tool, run };
}

test('every Create step has a chat tool, and the tool is the registry entry (not a second implementation)', () => {
  const { tool } = chat();
  for (const id of ['newTicket', 'fillSection', 'acceptSuggestion', 'confirmWhatWhy', 'proposeSection', 'addItem', 'markEdgeCase', 'markNoEdgeCases', 'removeItem', 'classify', 'createEpic', 'createComponent', 'saveDraft', 'createDraft', 'focus', 'openInChat']) {
    assert.ok(tool(id), id);
    assert.equal(tool(id).mode, 'po');
  }
  assert.equal(PO_ACTIONS.length, 62);
});

test('a chat conversation fills the template: the tools ask where VS Code asks (the person\'s own words, the confirm), and the panel hears each step', async () => {
  const { rig, tool, run } = chat();
  const started = await run('newTicket', { project: 'SHOP' });
  assert.match(started, /Ticket #1 is started/);
  // What and Why: the native confirmation carries the exact words, so the person's Allow is the person's own act
  const what = { draftId: 'Ticket #1', section: 'what', text: 'Guests keep their basket for 7 days.' };
  const card = tool('fillSection').confirmation!(what);
  assert.match(card.message, /put these words, which you wrote, in What of Ticket #1: "Guests keep their basket for 7 days\."/);
  assert.equal(tool('fillSection').needsConfirmation!(what), true);
  assert.equal(tool('fillSection').needsConfirmation!({ ...what, section: 'title', text: 'Keep a basket' }), false, 'a title needs no confirmation');
  assert.match(await run('fillSection', what), /What of Ticket #1 is set/);
  assert.match(await run('fillSection', { ...what, section: 'why', text: 'Orders are lost.' }), /Why of Ticket #1 is set/);
  const confirm = tool('confirmWhatWhy').confirmation!({ draftId: 'Ticket #1' });
  assert.match(confirm.message, /What: "Guests keep their basket for 7 days\."[\s\S]*Why: "Orders are lost\."/);
  assert.match(await run('confirmWhatWhy', { draftId: 'Ticket #1' }), /are confirmed/);
  rig.model.answer = () => '{"title": "Keep a guest basket for 7 days"}';
  assert.match(await run('proposeSection', { draftId: 'Ticket #1', section: 'title' }), /Title of Ticket #1/);
  assert.equal(tool('proposeSection').confirmation, undefined, 'a proposal is local and costs credits, not a write: no card');
  // every chat step told the panel it filled something, with the area
  const filled = rig.events.filter((e) => e.type === 'filled-from-chat');
  assert.deepEqual(filled.map((e) => e.type === 'filled-from-chat' && e.area), ['Template', 'What', 'Why', 'What', 'Title']);
  assert.ok(filled.every((e) => e.type === 'filled-from-chat' && e.key === 'Ticket #1'));
  assert.equal(rig.writes.length, 0, 'nothing reached Jira');
});

test('Create from chat: the confirmation is the full text of what is written; Allow is the consent; one write; asking again answers the key and writes nothing', async () => {
  const { rig, tool, run } = chat();
  await run('newTicket', { project: 'SHOP' });
  const id = 'Ticket #1';
  for (const [a, p] of [['fillSection', { section: 'what', text: 'Keep it.' }], ['fillSection', { section: 'why', text: 'Orders.' }], ['confirmWhatWhy', {}], ['fillSection', { section: 'title', text: 'Keep a guest basket' }], ['markNoEdgeCases', {}], ['addItem', { section: 'accs', text: 'Given a, then b.' }], ['classify', { field: 'priority', values: ['High'] }]] as const) {
    assert.doesNotMatch(await run(a, { draftId: id, ...p }), /not|refused|nothing was/i, a);
  }
  const card = tool('createDraft').confirmation!({ draftId: id });
  // Every created ticket goes to the developers (Refine by Devs)
  assert.match(card.message, /create "Keep a guest basket" \(Ticket #1\) in SHOP in Jira: it goes to the backlog, with priority High, label "refine-by-devs", and 1 acceptance criterion \(draft version \w+\)/);
  assert.match(await run('createDraft', { draftId: id }), /created \(Ticket #1 as SHOP-101\)/);
  assert.equal(rig.writes.length, 1);
  assert.equal(rig.writes[0]!.consent.via, 'tool-confirmation');
  assert.match(await run('createDraft', { draftId: id }), /already in Jira as SHOP-101\. Nothing was written\./);
  assert.equal(rig.writes.length, 1, 'a chat retry writes nothing');
});

test('the chat reads where the draft stands, including what was done in the panel (the history), through the focus tool', async () => {
  const { rig, run } = chat();
  await run('newTicket', { project: 'SHOP' });
  await rig.create.invoke('fillSection', { draftId: 'Ticket #1', section: 'what', text: 'Typed in the panel.' }, { origin: 'panel' });
  rig.model.answer = () => '{"suggestion": "A clearer what."}';
  await rig.create.invoke('proposeSection', { draftId: 'Ticket #1', section: 'what' }, { origin: 'panel' });
  const text = await run('focus', { key: 'Ticket #1' });
  assert.match(text, /Ticket #1 is open in the panel\./);
  assert.match(text, /What: "Typed in the panel\."/);
  assert.match(text, /Why: not written yet\./);
  assert.match(text, /A suggestion waits beside the person's text for What: only the person accepts it\./);
  assert.match(text, /Done in the panel lately: [^.]*You wrote What of Ticket #1 in the panel/);
  assert.match(text, /Still to do: Why, Title, Edge cases, Acceptance criteria, Details\./);
  assert.match(text, /Empty sections the agent can suggest now: Why \(jobs_poProposeSection with section gaps/, 'the chat learns it can fill the gaps');
  // a panel act never wrote into Copilot: the only trace is the draft's own history
  assert.ok(rig.events.some((e) => e.type === 'activity'));
});

test('a chat that is not allowed to put words in What and Why cannot: with the tool call alone (no Allow) the text does not land', async () => {
  const { rig } = chat();
  await rig.create.invoke('newTicket', { project: 'SHOP' }, { origin: 'tool' });
  const r = await rig.create.invoke('fillSection', { draftId: 'Ticket #1', section: 'why', text: 'Words the model made up.' }, { origin: 'tool' });
  assert.ok(!r.ok && r.refusal === 'no-consent');
  assert.equal(rig.store.get('Ticket #1')!.why, '');
});
