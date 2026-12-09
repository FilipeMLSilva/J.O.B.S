// A draft's chat is made once through the ChatSwitcher ("Creating - Ticket #n", named with Copilot's own /rename), and renamed "PO - KEY" after Create.
// No chat for the draft = no rename and no new chat. A /rename that fails leaves the work done and says so in words.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatSwitcher, MemoryChatStore, type SwitchPorts } from '../../chats/switch.js';
import { openItemChat, renameDraftChat, type DraftChatDeps } from './draftChat.js';

function rig(over: { tabs?: string[]; renameFails?: boolean } = {}) {
  const store = new MemoryChatStore();
  const calls: string[] = [];
  const tabs = over.tabs ?? [];
  const ports: SwitchPorts = {
    exec: async () => undefined,
    commands: async () => [],
    parseUri: (t) => t,
    openBeside: async () => undefined,
    focusOpen: async () => undefined,
    tabLabels: () => tabs,
    activateTab: async (l) => (calls.push(`activate ${l}`), tabs.includes(l)),
    currentChatTitle: () => undefined,
    toast: async () => undefined,
    sleep: async () => undefined,
    trace: () => undefined,
    report: () => undefined,
  };
  const switcher = new ChatSwitcher(store, ports);
  const deps: DraftChatDeps = {
    switcher,
    exec: async (command, ...args) => {
      const a = JSON.stringify(args[0] ?? '');
      calls.push(`${command} ${a}`);
      if (over.renameFails && a.includes('/rename PO - ')) throw new Error('rename is not available');
      if (command === 'workbench.action.chat.newChat') tabs.push('(new chat)');
    },
    sleep: async () => undefined,
    target: () => 'chat-view',
    trace: () => undefined,
  };
  return { store, calls, tabs, deps, switcher };
}
const renames = (calls: string[]): string[] => calls.filter((c) => c.includes('/rename'));

test('Open in chat for a draft creates its chat ONCE: newChat, /rename "Creating - Ticket #1", then the first message; a second click makes no second chat', async () => {
  const r = rig();
  assert.equal(await openItemChat('Ticket #1', r.deps), 'Creating - Ticket #1');
  assert.deepEqual(r.calls.slice(0, 2), ['workbench.action.chat.newChat ""', 'workbench.action.chat.open {"query":"/rename Creating - Ticket #1"}']);
  assert.match(r.calls[2]!, /jobs_poFocus tool for Ticket #1/);
  assert.equal(r.calls.filter((c) => c.endsWith('newChat ""')).length, 1);
  await openItemChat('Ticket #1', r.deps); // created a moment ago, its Uri is not yet recorded: no second chat
  assert.equal(r.calls.filter((c) => c.endsWith('newChat ""')).length, 1, 'created once, never twice');
});

test('after Create the draft\'s chat is renamed "PO - KEY" with /rename, and its record follows the new title', async () => {
  const r = rig({ tabs: ['Creating - Ticket #1'] });
  r.store.put({ title: 'Creating - Ticket #1', uri: 'vscode-chat-session://local/a', lastSeen: 0 });
  const out = await renameDraftChat('Ticket #1', 'SHOP-9', r.deps);
  assert.deepEqual(out, { renamed: true });
  assert.deepEqual(renames(r.calls), ['workbench.action.chat.open {"query":"/rename PO - SHOP-9"}']);
  assert.equal(r.store.get('Creating - Ticket #1'), undefined);
  assert.equal(r.store.get('PO - SHOP-9')?.uri, 'vscode-chat-session://local/a');
});

test('no chat for the draft means no rename and no new chat', async () => {
  const r = rig();
  const out = await renameDraftChat('Ticket #1', 'SHOP-9', r.deps);
  assert.deepEqual(out, { renamed: false });
  assert.deepEqual(r.calls, []);
});

test('a failed /rename leaves the create done and says so in words; the record keeps its old title', async () => {
  const r = rig({ tabs: ['Creating - Ticket #1'], renameFails: true });
  r.store.put({ title: 'Creating - Ticket #1', uri: 'vscode-chat-session://local/a', lastSeen: 0 });
  const out = await renameDraftChat('Ticket #1', 'SHOP-9', r.deps);
  assert.equal(out.renamed, false);
  assert.match(out.note!, /could not be renamed to "PO - SHOP-9".*keeps the name "Creating - Ticket #1".*ticket is created/);
  assert.ok(r.store.get('Creating - Ticket #1'));
});
