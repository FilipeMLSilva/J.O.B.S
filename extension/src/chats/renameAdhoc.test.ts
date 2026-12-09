import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdHocNames, ADHOC_NAME_MAX, cleanAdhocName } from './adhocNames.js';
import { renameAdhoc, renameSessionArg, type RenameAdhocPorts } from './renameAdhoc.js';
import { isOpenedTitle } from './sessionState.js';
import { ChatSwitcher, MemoryChatStore, type Memento, type SwitchPorts } from './switch.js';
import { MemoryLedgerStore, WorkLedger } from '../cockpit/ledger.js';
import { toolChatAction } from './toolChat.js';

function memento(): Memento & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return { data, get: <T>(k: string) => data[k] as T | undefined, update: (k, v) => void (data[k] = v) };
}

const URI = 'agent-host-copilotcli:/sess-1';

/** The real stores (names, switcher, ledger) under the rename, with VS Code's rename as a recording fake. */
function rig(opts: { chat?: boolean; retitle?: 'ok' | 'throws' } = {}) {
  const names = new AdHocNames(memento());
  const store = new MemoryChatStore();
  const sw = new ChatSwitcher(store, {} as SwitchPorts);
  const ledger = new WorkLedger(new MemoryLedgerStore(), () => 1000);
  const first = names.nameFor('k1');
  ledger.startAdhoc('chat-k1', first);
  if (opts.chat !== false) store.put({ title: first, uri: URI, lastSeen: 0 });
  store.put({ title: 'Dev - ABC-1', uri: 'agent-host-copilotcli:/sess-2', lastSeen: 0 });
  const retitled: [string, string][] = [];
  const ports: RenameAdhocPorts = {
    record: (id) => {
      const r = ledger.get(id);
      return r && r.kind === 'adhoc' ? { ...(r.chat ? { chat: r.chat } : {}), open: !r.key && r.status !== 'done' && r.status !== 'failed' } : undefined;
    },
    renameRecord: (id, n) => ledger.renameAdhoc(id, n),
    renameNames: (a, b) => names.rename(a, b),
    chatOf: (t) => sw.uriOf(t),
    relink: (a, b) => sw.rename(a, b),
    isReserved: isOpenedTitle,
    retitleChat: async (uri, n) => {
      if (opts.retitle === 'throws') throw new Error('command not found');
      retitled.push([uri, n]);
      return true;
    },
  };
  return { names, sw, ledger, ports, retitled, first };
}

test('Renaming ad-hoc work moves its row, its chat link and its name together, and asks VS Code to rename the chat', async () => {
  const r = rig();
  const out = await renameAdhoc(r.ports, 'chat-k1', '  Login   crash fix ');
  assert.deepEqual(out, { ok: true, name: 'Login crash fix', chat: 'asked', message: 'Renamed to "Login crash fix". The chat takes the name you confirmed in VS Code\'s box.' });
  assert.deepEqual([r.ledger.get('chat-k1')!.title, r.ledger.get('chat-k1')!.chat], ['Login crash fix', 'Login crash fix']);
  assert.equal(r.sw.uriOf('Login crash fix'), URI);
  assert.equal(r.sw.uriOf(r.first), undefined, 'the old title no longer holds the chat');
  assert.equal(r.names.nameFor('k1'), 'Login crash fix', 'the chat\'s next turn keeps the new name');
  assert.ok(r.names.isAdhoc('Login crash fix') && r.names.isAdhoc('Ad-Hoc #9') && !r.names.isAdhoc('Dev - ABC-1'));
  assert.deepEqual(r.retitled, [[URI, 'Login crash fix']]);
  assert.equal(r.names.nameFor('k2'), 'Ad-Hoc #2', 'the counter does not move back or skip');
});

test('A rename is refused for an empty or too long name, a reserved title, a name another chat has, and work that is not open ad-hoc work', async () => {
  const r = rig();
  for (const bad of ['   ', 'x'.repeat(ADHOC_NAME_MAX + 1), 'Dev - ABC-9', 'Agentic Setup Wizard', 'Dev - ABC-1']) {
    const out = await renameAdhoc(r.ports, 'chat-k1', bad);
    assert.equal(out.ok, false, bad);
  }
  assert.equal(r.ledger.get('chat-k1')!.chat, r.first, 'nothing changed');
  assert.deepEqual(r.retitled, []);
  r.ledger.closeAdhoc('chat-k1', 'done');
  assert.equal((await renameAdhoc(r.ports, 'chat-k1', 'Later')).ok, false, 'closed work keeps its name');
  assert.equal((await renameAdhoc(r.ports, 'missing', 'Later')).ok, false);
});

test('With no chat recorded only J.O.B.S changes; when VS Code cannot rename the chat, J.O.B.S still holds the new name and says so', async () => {
  const none = rig({ chat: false });
  const a = await renameAdhoc(none.ports, 'chat-k1', 'Spike');
  assert.equal(a.ok && a.chat, 'no-chat');
  assert.equal(none.ledger.get('chat-k1')!.chat, 'Spike');
  assert.deepEqual(none.retitled, []);
  const broken = rig({ retitle: 'throws' });
  const b = await renameAdhoc(broken.ports, 'chat-k1', 'Spike');
  assert.equal(b.ok && b.chat, 'not-renamed');
  assert.match(b.message, /could not rename the chat itself/);
  assert.equal(broken.sw.uriOf('Spike'), URI);
});

test('Without a VS Code retitle (the cockpit), the name typed is final: no second box, the row, link and name move, and it says so', async () => {
  const r = rig();
  const { retitleChat: _gone, ...ports } = r.ports;
  const out = await renameAdhoc(ports, 'chat-k1', '2.5.4 Improvements');
  assert.deepEqual(out, { ok: true, name: '2.5.4 Improvements', chat: 'kept', message: 'Renamed to "2.5.4 Improvements". A click on it still opens its chat; the chat\'s own title in VS Code is left as it was.' });
  assert.equal(r.sw.uriOf('2.5.4 Improvements'), URI);
  assert.equal(r.ledger.get('chat-k1')!.title, '2.5.4 Improvements');
  assert.deepEqual(r.retitled, [], 'VS Code was not asked');
});

test('CleanAdhocName trims and joins whitespace; renameSessionArg names the Copilot CLI provider or a local chat', () => {
  assert.deepEqual(cleanAdhocName(' a \n b ', { isReserved: () => false, taken: () => false }), { name: 'a b' });
  assert.deepEqual(renameSessionArg('U', 'agent-host-copilotcli', 'N'), { resource: 'U', label: 'N', providerType: 'agent-host-copilotcli' });
  assert.equal(renameSessionArg('U', 'vscode-chat-session', 'N').providerType, 'local');
});

test('ChatSwitcher.rename moves a link only to a free title', () => {
  const store = new MemoryChatStore();
  const sw = new ChatSwitcher(store, {} as SwitchPorts);
  store.put({ title: 'A', uri: 'u1', lastSeen: 0 });
  store.put({ title: 'B', uri: 'u2', lastSeen: 0 });
  assert.equal(sw.rename('A', 'B'), false);
  assert.equal(sw.rename('missing', 'C'), false);
  assert.equal(sw.rename('A', 'C'), true);
  assert.deepEqual([sw.uriOf('C'), sw.uriOf('A'), sw.titleOfUri('u1')], ['u1', undefined, 'C']);
});

test('A renamed ad-hoc chat is still ad-hoc work for the handoff hand-over (toolChatAction.isAdhoc)', () => {
  const base = { uri: 'u', recordedAs: 'Login crash fix', handoffTitle: 'Dev - ABC-1', handoffExpected: true };
  assert.deepEqual(toolChatAction(base), { kind: 'none' }, 'without the names, a custom name is not known to be ad-hoc work');
  assert.deepEqual(toolChatAction({ ...base, isAdhoc: (t) => t === 'Login crash fix' }), { kind: 'handoff', title: 'Dev - ABC-1', releaseAdhoc: 'Login crash fix' });
});
