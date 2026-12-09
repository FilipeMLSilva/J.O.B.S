// The chat of an ITSM ticket: the title form, and the open sequence in J.O.B.S Dev (the ITSM agent is retired).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HANDOFF_AGENT, type OpenPorts } from '../handoff/chat.js';
import { isOpenedTitle } from '../chats/sessionState.js';
import { ITSM_AGENT, itsmChatTitle, numberOfItsmTitle, openItsmChat } from './chat.js';

function ports(failOn?: string) {
  const calls: [string, ...unknown[]][] = [];
  const toasts: string[] = [];
  const clip: string[] = [];
  const p: OpenPorts = {
    exec: async (command, ...args) => {
      calls.push([command, ...args]);
      if (failOn && (command === failOn || JSON.stringify(args).includes(failOn))) throw new Error('refused');
    },
    commands: async () => [],
    clipboard: async (t) => void clip.push(t),
    toast: (m) => void toasts.push(m),
    sleep: async () => undefined,
    trace: () => undefined,
  };
  return { p, calls, toasts, clip };
}

test('the title is "ITSM - <number>" and the chat-title matcher knows the form', () => {
  assert.equal(itsmChatTitle('INC0012345'), 'ITSM - INC0012345');
  assert.equal(numberOfItsmTitle('ITSM - INC0012345'), 'INC0012345');
  assert.equal(numberOfItsmTitle('ITSM - nonsense'), undefined);
  assert.equal(isOpenedTitle('ITSM - INC0012345'), true);
  assert.equal(isOpenedTitle('ITSM - RITM0045120'), true);
  assert.equal(isOpenedTitle('ITSM - '), false);
  assert.equal(isOpenedTitle('Dev - ABC-1'), true, 'the others are unchanged');
});

test('a new chat, named, then the context sent in J.O.B.S Dev', async () => {
  const r = ports();
  const out = await openItsmChat(r.p, { number: 'INC0012345', query: 'ITSM - INC0012345: triage this ticket.\n...' });
  assert.equal(out.ok, true);
  assert.deepEqual(r.calls.map((c) => c[0]), ['workbench.action.chat.newChat', 'workbench.action.chat.open', 'workbench.action.chat.open']);
  assert.deepEqual(r.calls[1]![1], { query: '/rename ITSM - INC0012345' });
  assert.deepEqual(r.calls[2]![1], { mode: ITSM_AGENT, query: 'ITSM - INC0012345: triage this ticket.\n...' });
  assert.equal(ITSM_AGENT, 'J.O.B.S Dev');
  assert.equal(ITSM_AGENT, HANDOFF_AGENT['dev-writer'], 'the agent a Dev handoff opens in');
});

test('a chat that cannot open puts the context on the clipboard and says so; a refused rename is not fatal', async () => {
  const bad = ports('workbench.action.chat.newChat');
  const out = await openItsmChat(bad.p, { number: 'INC1000001', query: 'the context' });
  assert.equal(out.ok, false);
  assert.deepEqual(bad.clip, ['the context']);
  assert.match(bad.toasts[0]!, /could not open "ITSM - INC1000001"/);
  const norename = ports('/rename');
  const ok = await openItsmChat(norename.p, { number: 'INC1000001', query: 'q' });
  assert.equal(ok.ok, true);
  assert.equal(ok.naming, 'first-line');
});
