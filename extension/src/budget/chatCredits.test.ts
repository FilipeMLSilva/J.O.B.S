import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatCreditsReader, itemChats, itemCreditsOf, sessionCreditsOf, sessionIdOf, ticketChatCredits } from './chatCredits.js';

const row = (turn?: number, total?: number): string => JSON.stringify({ inputTokens: 1, _meta: { copilotUsage: { ...(turn !== undefined ? { totalNanoAiu: turn } : {}), ...(total !== undefined ? { sessionTotalNanoAiu: total } : {}) } } });

test('a session costs its turns summed, or the session total when that is larger (rewound turns); nothing known is undefined', () => {
  assert.equal(sessionCreditsOf([row(26.78e9, 25.34e9), row(22.58e9, 47.42e9)]), 49.36);
  assert.equal(sessionCreditsOf([row(1e9, 90e9), row(2e9, 50e9)]), 90);
  assert.equal(sessionCreditsOf(['not json', JSON.stringify({ _meta: {} }), row(-5)]), undefined);
});

test('only agent-host chats have a session id', () => {
  assert.equal(sessionIdOf('agent-host-copilotcli:/b8654918-a379-4771-8f0b-c119c85b65ef'), 'b8654918-a379-4771-8f0b-c119c85b65ef');
  assert.equal(sessionIdOf('vscode-chat-session://local/abc'), undefined);
});

test("an item's chats: its named chats and every opener chat of its keys, one per session", () => {
  const rec = (title: string, uri: string) => ({ title, uri, lastSeen: 0 });
  const records = [rec('Dev - ABC-1', 'u1'), rec('Review - ABC-1', 'u2'), rec('PO - ABC-12', 'u3'), rec('Ad-Hoc #3', 'u4'), rec('Ad-Hoc #3 copy', 'u1'), rec('Scaffold Agent - ABC-1', 'u5')];
  assert.deepEqual(itemChats(records, ['Ad-Hoc #3'], ['ABC-1']).map((r) => r.uri), ['u1', 'u2', 'u4']);
  assert.deepEqual(itemChats(records, [undefined], [undefined]), []);
});

test("an item's credits add J.O.B.S's own calls (USD x 100) to its chats; unknown chats are left out, not zero", () => {
  assert.deepEqual(itemCreditsOf([10, undefined, 5], 0.25), { credits: 40, chat: 15, jobs: 25, chats: 2 });
  assert.equal(itemCreditsOf([undefined], 0), undefined);
});

test('a session is re-read only when its files change', () => {
  let reads = 0;
  let mtime = 1;
  const reader = new ChatCreditsReader('/data', () => (reads++, [row(3e9)]), () => ({ mtimeMs: mtime, size: 1 }));
  const uri = 'agent-host-copilotcli:/b8654918-a379-4771-8f0b-c119c85b65ef';
  assert.equal(reader.creditsOf(uri), 3);
  reader.creditsOf(uri);
  assert.equal(reads, 1);
  mtime = 2;
  reader.creditsOf(uri);
  assert.equal(reads, 2);
});

test("A ticket's chats for the run ledger: no database yet is 0, a failed read is unknown (never a shrink)", () => {
  const rec = (title: string, uri: string) => ({ title, uri, lastSeen: 0 });
  const records = [rec('Dev - ABC-1', 'agent-host-copilotcli:/aaaaaaaa-1'), rec('Review - ABC-1', 'agent-host-copilotcli:/bbbbbbbb-2'), rec('PO - ABC-1', 'vscode-chat-session://local/x')];
  let failing = false;
  const reader = new ChatCreditsReader('/data', (db) => (db.includes('bbbbbbbb') ? (failing ? undefined : [row(7e9)]) : []), (p) => (p.includes('aaaaaaaa') && !p.endsWith('-wal') ? undefined : { mtimeMs: failing ? 2 : 1, size: 1 }));
  assert.equal(ticketChatCredits(records, 'ABC-1', reader), 7);
  failing = true;
  assert.equal(ticketChatCredits(records, 'ABC-1', reader), undefined);
});
