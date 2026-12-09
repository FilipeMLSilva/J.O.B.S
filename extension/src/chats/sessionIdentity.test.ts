// The session identity of a J.O.B.S handoff chat (resource, id, harness), recorded on the handoff and read back. Fakes only.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HandoffEntry } from '../context/types.js';
import { harnessOf, identityOfToken, preferSession, recordHandoffSession, sessionForTitle, sessionLine, type HandoffStorePort } from './sessionIdentity.js';

const token = (uri: string, extra: Record<string, unknown> = {}) => ({ sessionResource: { scheme: uri.split(':')[0], toString: () => uri }, ...extra });
const entry = (id: string, over: Partial<HandoffEntry> = {}): HandoffEntry => ({ id, role: 'reviewer', ticket: 'ABC-1', status: 'running', startedAt: 1, updatedAt: 1, resumed: 0, report: '', milestones: [], transcript: '', ...over });

test('the harness is read from the session resource: Local, Copilot (agent host) or unknown', () => {
  assert.equal(harnessOf('vscode-chat-session://local/abc'), 'local');
  assert.equal(harnessOf('agent-host-copilotcli:/80b1ebc9'), 'copilot');
  assert.equal(harnessOf('copilotcli:/80b1ebc9'), 'copilot');
  assert.equal(harnessOf('copilot-cloud-agent:/x'), 'unknown');
});

test('the identity comes from the token: its sessionResource, and its own sessionId when the host gives one, else the resource\'s last segment', () => {
  assert.deepEqual(identityOfToken(token('vscode-chat-session://local/YWJj')), { sessionResource: 'vscode-chat-session://local/YWJj', sessionId: 'YWJj', harness: 'local' });
  assert.deepEqual(identityOfToken(token('agent-host-copilotcli:/s1', { sessionId: 'host-id' })), { sessionResource: 'agent-host-copilotcli:/s1', sessionId: 'host-id', harness: 'copilot' });
  assert.equal(identityOfToken({}), undefined);
  assert.equal(identityOfToken(undefined), undefined);
});

test('recorded on the handoff once, saved only when it changes; read back as one line in the handoff context', () => {
  const state = { handoffs: [entry('h-1'), entry('h-2')] };
  let saves = 0;
  const store: HandoffStorePort = { get: () => state, update: (fn) => (saves++, fn(state)) };
  const id = identityOfToken(token('vscode-chat-session://local/abc'))!;
  assert.equal(recordHandoffSession(store, 'h-1', id), true);
  assert.equal(recordHandoffSession(store, 'h-1', id), false, 'the same identity again: nothing saved');
  assert.equal(recordHandoffSession(store, 'h-9', id), false, 'an unknown handoff');
  assert.equal(saves, 1);
  assert.deepEqual([state.handoffs[0]!.sessionResource, state.handoffs[0]!.sessionId, state.handoffs[0]!.harness], ['vscode-chat-session://local/abc', 'abc', 'local']);
  assert.equal(state.handoffs[1]!.sessionResource, undefined);
  assert.match(sessionLine(state.handoffs[0]!), /harness local, session id abc, resource vscode-chat-session:\/\/local\/abc; sub-agent hand-off works here/);
  assert.equal(sessionLine(state.handoffs[1]!), '');
  assert.match(sessionLine({ sessionResource: 'agent-host-copilotcli:/s1', harness: 'copilot' }), /needs a Local chat/);
});

test('the session of a chat title is the newest handoff\'s that recorded one; the title\'s own link wins when the two differ', () => {
  const hs = [entry('h-1', { updatedAt: 1, sessionResource: 'old' }), entry('h-2', { updatedAt: 5, sessionResource: 'new' }), entry('h-3', { ticket: 'ABC-2', updatedAt: 9, sessionResource: 'other' })];
  const titleOf = (h: HandoffEntry) => `Review - ${h.ticket}`;
  assert.equal(sessionForTitle(hs, 'Review - ABC-1', titleOf), 'new');
  assert.equal(sessionForTitle(hs, 'Review - ABC-9', titleOf), undefined);
  assert.equal(preferSession('new', undefined), 'new');
  assert.equal(preferSession(undefined, 'rec'), 'rec');
  assert.equal(preferSession('new', 'new'), 'new');
  assert.equal(preferSession('old', 'rec'), 'rec');
});
