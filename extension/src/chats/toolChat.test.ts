// A chat that uses J.O.B.S through its LM tools: ad-hoc work, a handoff's own chat, or an item it already is.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scaffoldTitle } from '../roster/scaffold.js';
import { ParticipantTurns, RecentToolChats, resolveAdhocChat, setupToolClaims, toolChatAction } from './toolChat.js';

const U = 'agent-host-copilotcli:/aaaa';

test('a chat J.O.B.S has never seen that calls any J.O.B.S tool is ad-hoc work; one already recorded keeps its title', () => {
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: undefined }), { kind: 'adhoc' });
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: 'Ad-Hoc #3' }), { kind: 'none' });
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: 'Dev - ABC-1' }), { kind: 'none' });
  assert.deepEqual(toolChatAction({ uri: undefined, recordedAs: undefined }), { kind: 'none' }, 'no session: nothing to record');
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: undefined, participantTurn: true }), { kind: 'none' }, 'the @jobs participant records its own chat');
});

test('a handoff tool records the chat J.O.B.S just opened for it as the handoff\'s, never takes over a chat that already is something else', () => {
  const opened = { handoffExpected: true };
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: undefined, handoffTitle: 'Review - ABC-1', ...opened }), { kind: 'handoff', title: 'Review - ABC-1' });
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: 'Review - ABC-1', handoffTitle: 'Review - ABC-1', ...opened }), { kind: 'none' });
  // An ad-hoc chat inspecting a handoff that has its own chat stays ad-hoc (the bug: it became "Review - ABC-1").
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: 'Ad-Hoc #2', handoffTitle: 'Review - ABC-1', handoffUri: 'agent-host-copilotcli:/bbbb', ...opened }), { kind: 'none' });
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: 'Dev - ABC-2', handoffTitle: 'Review - ABC-1', ...opened }), { kind: 'none' });
  // A dedicated chat whose first call was another tool got an ad-hoc name; its handoff has no chat yet, so it is this one.
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: 'Ad-Hoc #2', handoffTitle: 'Review - ABC-1', ...opened }), { kind: 'handoff', title: 'Review - ABC-1', releaseAdhoc: 'Ad-Hoc #2' });
});

test('A chat J.O.B.S did not just open for a handoff, or whose own title is another, only LOOKS at the handoff: it is ad-hoc work', () => {
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: undefined, handoffTitle: 'Review - ABC-1' }), { kind: 'adhoc' }, 'the field case: a chat that loaded a review handoff to work on J.O.B.S');
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: undefined, handoffTitle: 'Review - ABC-1', handoffExpected: true, contradicted: true }), { kind: 'adhoc' });
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: 'Ad-Hoc #2', handoffTitle: 'Review - ABC-1' }), { kind: 'none' }, 'and an ad-hoc chat stays what it is');
});

test('ParticipantTurns counts nested turns per session', () => {
  const p = new ParticipantTurns();
  p.begin(U);
  p.begin(U);
  p.end(U);
  assert.equal(p.has(U), true);
  p.end(U);
  assert.equal(p.has(U), false);
  assert.equal(p.has(undefined), false);
});

test('The ad-hoc row of a status call: the calling session first; with no session, the id J.O.B.S gave the chat or its current name (a rename keeps the id); never a closed row', () => {
  const rows = [
    { id: 'chat-59820f33a2', kind: 'adhoc', title: 'ITSM Spike Pipeline', status: 'running' },
    { id: 'chat-59281d21b4', kind: 'adhoc', title: 'Repo AdHoc Spike', status: 'running' },
    { id: 'chat-old', kind: 'adhoc', title: 'Ad-Hoc #9', status: 'done' },
    { id: 'run:ABC-1', kind: 'run', title: 'ABC-1' },
  ];
  assert.deepEqual(resolveAdhocChat(rows, 'chat-59820f33a2', undefined), { id: 'chat-59820f33a2' });
  assert.deepEqual(resolveAdhocChat(rows, undefined, undefined), { why: 'no-session' });
  assert.deepEqual(resolveAdhocChat(rows, undefined, 'chat-59820f33a2'), { id: 'chat-59820f33a2' });
  assert.deepEqual(resolveAdhocChat(rows, undefined, 'itsm spike pipeline'), { id: 'chat-59820f33a2' }, 'its name as the cockpit lists it, after the rename: with no session and exactly one open ad-hoc row of that name it is accepted (N10 ruling 2026-11-20)');
  assert.deepEqual(resolveAdhocChat(rows, undefined, 'Ad-Hoc #9'), { why: 'no-session' }, 'a closed row is not reopened');
  assert.deepEqual(resolveAdhocChat(rows, undefined, 'run:ABC-1'), { why: 'no-session' }, 'only ad-hoc rows');
  assert.deepEqual(resolveAdhocChat(rows, 'chat-unknown', undefined), { why: 'not-adhoc' });
});

test('F2b N10: a chat with a known session changes only its own row; another row named by hint is a question for the person, never a silent change', { timeout: 10_000 }, () => {
  const rows = [
    { id: 'chat-a', kind: 'adhoc', title: 'Chat A', status: 'running' },
    { id: 'chat-b', kind: 'adhoc', title: 'Chat B', status: 'running' },
  ];
  assert.deepEqual(resolveAdhocChat(rows, 'chat-a', 'chat-a'), { id: 'chat-a' }, 'its own id as the hint is still its own row');
  assert.deepEqual(resolveAdhocChat(rows, 'chat-a', 'Chat A'), { id: 'chat-a' });
  assert.deepEqual(resolveAdhocChat(rows, 'chat-a', 'chat-b'), { other: { id: 'chat-b', title: 'Chat B' } }, 'by id');
  assert.deepEqual(resolveAdhocChat(rows, 'chat-a', 'chat b'), { other: { id: 'chat-b', title: 'Chat B' } }, 'by name');
  assert.deepEqual(resolveAdhocChat(rows, 'chat-a', 'nobody'), { id: 'chat-a' }, 'a hint that names no row leaves it on its own');
});

test('N10 ruling 2026-11-20: with no session, a name is accepted only when exactly one open ad-hoc row has it; otherwise nothing is changed silently', { timeout: 10_000 }, () => {
  const one = [{ id: 'chat-a', kind: 'adhoc', title: 'Chat A', status: 'running' }, { id: 'chat-b', kind: 'adhoc', title: 'Chat B', status: 'running' }];
  assert.deepEqual(resolveAdhocChat(one, undefined, 'Chat A'), { id: 'chat-a' });
  assert.deepEqual(resolveAdhocChat(one, undefined, 'chat-a'), { id: 'chat-a' });
  const twins = [...one, { id: 'chat-c', kind: 'adhoc', title: 'chat a', status: 'running' }];
  assert.deepEqual(resolveAdhocChat(twins, undefined, 'Chat A'), { why: 'no-session' }, 'two open rows of that name: not guessed');
  const closed = [{ id: 'chat-a', kind: 'adhoc', title: 'Chat A', status: 'running' }, { id: 'chat-d', kind: 'adhoc', title: 'Chat A', status: 'done' }];
  assert.deepEqual(resolveAdhocChat(closed, undefined, 'Chat A'), { id: 'chat-a' }, 'a closed row of the same name does not count');
  assert.deepEqual(resolveAdhocChat(one, 'chat-a', 'Chat B'), { other: { id: 'chat-b', title: 'Chat B' } }, 'a known session naming ANOTHER row still asks');
});

test('M5a-fix: a Scaffold Agent chat (opened by J.O.B.S, titled by VS Code after its first line) is never filed as Ad-Hoc #n, whichever tool it calls first', () => {
  for (const title of [scaffoldTitle('acme/web'), scaffoldTitle('acme/web', 'Review'), `${scaffoldTitle('acme/web')} (draft)`]) {
    assert.deepEqual(toolChatAction({ uri: U, recordedAs: undefined, sessionLabel: title }), { kind: 'none' }, title);
  }
  // the handoff path is unchanged, and a chat the person opened is still ad-hoc work
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: undefined, sessionLabel: 'Fix the login bug' }), { kind: 'adhoc' });
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: undefined, sessionLabel: 'Scaffold Agents - acme/web' }), { kind: 'adhoc' });
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: undefined, sessionLabel: undefined }), { kind: 'adhoc' });
  assert.deepEqual(toolChatAction({ uri: U, recordedAs: undefined, handoffTitle: 'Review - ABC-1', handoffExpected: true, sessionLabel: 'Review - ABC-1' }), { kind: 'handoff', title: 'Review - ABC-1' });
});

test('A status call with no session falls back on the one chat that called J.O.B.S lately; an explicit chat wins; two chats are not guessed', () => {
  const rows = [
    { id: 'chat-a', kind: 'adhoc', title: 'Chat A', status: 'running' },
    { id: 'chat-b', kind: 'adhoc', title: 'Chat B', status: 'running' },
  ];
  const recent = new RecentToolChats(60_000);
  recent.note('chat-a', undefined, 1_000); // jobsSessionContext in chat A
  const fallback = recent.lookup(undefined, 2_000);
  assert.equal(fallback, 'chat-a');
  assert.deepEqual(resolveAdhocChat(rows, undefined, undefined, fallback), { id: 'chat-a' }, 'the field case: no session, no chat input');
  assert.deepEqual(resolveAdhocChat(rows, undefined, 'chat-b', fallback), { id: 'chat-b' }, 'the explicit chat input wins, without a modal');
  assert.deepEqual(resolveAdhocChat(rows, undefined, 'nobody', fallback), { why: 'no-session' }, 'a chat input that names no row is not replaced by the guess');
  assert.deepEqual(resolveAdhocChat(rows, undefined, undefined, 'chat-gone'), { why: 'no-session' }, 'only an open ad-hoc row');
  assert.equal(recent.lookup(undefined, 1_000 + 61_000), undefined, 'too long ago');
  recent.note('chat-b', 'sid-b', 3_000);
  assert.equal(recent.lookup(undefined, 4_000), undefined, 'two chats lately: ambiguous');
  assert.deepEqual(resolveAdhocChat(rows, undefined, undefined, recent.lookup(undefined, 4_000)), { why: 'no-session' });
  assert.equal(recent.lookup('sid-b', 4_000), 'chat-b', 'a token with its session id finds its own chat');
  assert.equal(recent.lookup('sid-unknown', 4_000), undefined, 'a session id never recorded is another chat: not guessed');
});

test('A Setup tool claims only a Setup chat; ad-hoc work saving a setting stays ad-hoc', () => {
  const titles = ['Agentic Setup Wizard', 'Configure J.O.B.S'];
  assert.equal(setupToolClaims({ sessionLabel: 'Configure J.O.B.S', expecting: false, titles }), true);
  assert.equal(setupToolClaims({ sessionLabel: 'Agentic Setup Wizard - step 3', expecting: false, titles }), true);
  assert.equal(setupToolClaims({ sessionLabel: undefined, expecting: true, titles }), true, 'J.O.B.S just opened it as the Setup chat');
  assert.equal(setupToolClaims({ sessionLabel: 'Login and browser focus issues', expecting: false, titles }), false);
  assert.equal(setupToolClaims({ sessionLabel: undefined, expecting: false, titles }), false);
});
