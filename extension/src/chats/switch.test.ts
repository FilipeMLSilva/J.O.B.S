// Item 6 + tech-debt T8: the chat switcher with fake ports. Pure of the editor.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatSwitcher, CHAT_STORE_KEY, CMD_EDITOR, CMD_SIDE, CMD_TO_VIEW, MementoChatStore, MemoryChatStore, PENDING_CREATE_MS, sessionUriOf, type Memento, type SwitchPorts } from './switch.js';

const URI = 'vscode-chat-session://local/abc123';
const token = (uri = URI) => ({ sessionResource: { scheme: 'vscode-chat-session', toString: () => uri } });

interface Rig {
  sw: ChatSwitcher;
  store: MemoryChatStore;
  calls: string[];
  toasts: string[];
  reports: string[];
  clock: { now: number };
  picks: { value: string | undefined };
}

function rig(over: { known?: string[]; execFails?: string[]; openFails?: boolean; focusFails?: boolean; openUris?: string[]; tabs?: string[]; activateOk?: boolean; current?: string; createFails?: boolean; slowCreate?: boolean; link?: boolean | 'throws' } = {}): Rig {
  const store = new MemoryChatStore();
  const calls: string[] = [];
  const toasts: string[] = [];
  const reports: string[] = [];
  const clock = { now: 1_000_000 };
  const picks: { value: string | undefined } = { value: undefined };
  const ports: SwitchPorts = {
    async exec(command, ...args) {
      calls.push(`exec ${command}${args.length ? ' ' + JSON.stringify(args) : ''}`);
      if (over.execFails?.includes(command)) throw new Error(`${command} failed`);
      return undefined;
    },
    async commands() {
      return over.known ?? [CMD_SIDE, CMD_EDITOR, CMD_TO_VIEW, 'workbench.action.chat.history'];
    },
    parseUri: (t) => ({ uri: t }),
    async openBeside() {
      calls.push('open beside');
      if (over.openFails) throw new Error('open failed');
    },
    async focusOpen() {
      calls.push('focus open');
      if (over.openFails || over.focusFails) throw new Error('focus failed');
    },
    openUris: () => over.openUris ?? [],
    async openLink(link) {
      calls.push(`link ${link}`);
      if (over.link === 'throws') throw new Error('no opener');
      return over.link ?? true;
    },
    tabLabels: () => over.tabs ?? [],
    async activateTab(label) {
      calls.push(`activate ${label}`);
      return over.activateOk ?? true;
    },
    currentChatTitle: () => over.current,
    async toast(message, ...buttons) {
      toasts.push(`${message} [${buttons.join(',')}]`);
      return picks.value;
    },
    sleep: async () => {},
    trace: () => {},
    report: (stage, sample) => reports.push(`${stage}:${sample}`),
  };
  rigPorts.set(store, ports);
  return { sw: new ChatSwitcher(store, ports, () => clock.now), store, calls, toasts, reports, clock, picks };
}
const rigPorts = new WeakMap<MemoryChatStore, SwitchPorts>();
const portsOf = (r: Rig): SwitchPorts => rigPorts.get(r.store)!;
const record = (r: Rig, title = 'Dev - ABC-1'): void => r.store.put({ title, uri: URI, lastSeen: 0 });
const created = (r: Rig): number => r.calls.filter((c) => c === 'create').length;
const create = (r: Rig, fail = false) => async (): Promise<void> => {
  r.calls.push('create');
  await new Promise((res) => setTimeout(res, 5));
  if (fail) throw new Error('newChat failed');
};

test('a recorded chat switches by the side command with the resource; nothing is created', async () => {
  const r = rig();
  record(r);
  const out = await r.sw.focus('Dev - ABC-1', { create: create(r) });
  assert.deepEqual(out, { ok: true, how: 'command', title: 'Dev - ABC-1' });
  assert.deepEqual(r.calls, [`exec ${CMD_SIDE} [{"resource":{"uri":"${URI}"}}]`]);
  assert.equal(r.store.get('Dev - ABC-1')!.lastSeen > 0, true, 'lastSeen refreshed');
});

test('the side command throws: falls back to vscode.open beside', async () => {
  const r = rig({ execFails: [CMD_SIDE] });
  record(r);
  const out = await r.sw.focus('Dev - ABC-1');
  assert.equal(out.how, 'open');
  assert.deepEqual(r.calls.slice(-1), ['open beside']);
});

test('both throw: a tab with the title is activated', async () => {
  const r = rig({ execFails: [CMD_SIDE], openFails: true, tabs: ['Dev - ABC-1'] });
  record(r);
  const out = await r.sw.focus('Dev - ABC-1');
  assert.equal(out.how, 'tab');
  assert.ok(r.calls.includes('activate Dev - ABC-1'));
});

test('the current chat is used when its title matches and nothing else worked', async () => {
  const r = rig({ execFails: [CMD_SIDE], openFails: true, current: 'Dev - ABC-1' });
  record(r);
  assert.equal((await r.sw.focus('Dev - ABC-1')).how, 'current');
});

test('everything fails: NO create call, a toast with Open History, one report; the toast button opens History', async () => {
  const r = rig({ execFails: [CMD_SIDE], openFails: true });
  record(r);
  r.picks.value = 'Open History';
  const out = await r.sw.focus('Dev - ABC-1', { create: create(r) });
  assert.equal(out.ok, false);
  assert.equal(out.how, 'failed');
  assert.equal(created(r), 0, 'a recorded chat is never recreated');
  assert.ok(!r.calls.some((c) => /newChat/.test(c)));
  assert.equal(r.toasts.length, 1);
  assert.match(r.toasts[0]!, /Find it in the chat History\. \[Open History\]/);
  assert.equal(r.reports.length, 1);
  assert.match(r.reports[0]!, /^chat-switch:/);
  await new Promise((res) => setTimeout(res, 5));
  assert.ok(r.calls.includes('exec workbench.action.chat.history'));
});

test('when this VS Code knows no History command the toast has no button', async () => {
  const r = rig({ known: [], openFails: true });
  record(r);
  await r.sw.focus('Dev - ABC-1');
  assert.match(r.toasts[0]!, /\[\]$/);
});

test('target chat-view: the editor command then the move to the view, in that order, with a pause; otherwise side', async () => {
  const r = rig();
  record(r);
  const out = await r.sw.focus('Dev - ABC-1', { target: 'chat-view' });
  assert.equal(out.how, 'view');
  assert.deepEqual(r.calls, [`exec ${CMD_EDITOR} [{"resource":{"uri":"${URI}"}}]`, `exec ${CMD_TO_VIEW}`]);
  const unknown = rig({ known: [CMD_SIDE] });
  record(unknown);
  assert.equal((await unknown.sw.focus('Dev - ABC-1', { target: 'chat-view' })).how, 'command', 'a host without the two commands uses the side route');
  const broken = rig({ execFails: [CMD_TO_VIEW] });
  record(broken);
  assert.equal((await broken.sw.focus('Dev - ABC-1', { target: 'chat-view' })).how, 'command', 'a failed view move falls back to side');
});

test('no record + focusOnly = none, nothing created', async () => {
  const r = rig();
  const out = await r.sw.focus('Dev - ABC-1', { focusOnly: true, create: create(r) });
  assert.deepEqual([out.ok, out.how], [false, 'none']);
  assert.equal(created(r), 0);
  assert.equal((await r.sw.focus('Dev - ABC-1')).how, 'none', 'no create port: also none');
});

test('no record but the chat is current or has a tab: it is used, not created', async () => {
  const cur = rig({ current: 'Dev - ABC-1' });
  assert.equal((await cur.sw.focus('Dev - ABC-1', { create: create(cur) })).how, 'current');
  assert.equal(created(cur), 0);
  const tab = rig({ tabs: ['Dev - ABC-1'] });
  assert.equal((await tab.sw.focus('Dev - ABC-1', { create: create(tab) })).how, 'tab');
  assert.equal(created(tab), 0);
});

test('no record + create: created once for two concurrent calls (the per-title lock)', async () => {
  const r = rig();
  const [a, b] = await Promise.all([r.sw.focus('Dev - ABC-1', { create: create(r) }), r.sw.focus('Dev - ABC-1', { create: create(r) })]);
  assert.equal(created(r), 1);
  assert.equal(a.how, 'created');
  assert.equal(b.how, 'created', 'the second joined the first');
  // different titles do not block each other
  await Promise.all([r.sw.focus('Dev - ABC-2', { create: create(r) }), r.sw.focus('Dev - ABC-3', { create: create(r) })]);
  assert.equal(created(r), 3);
});

test('a failed create reports failed, with the message, and may be tried again', async () => {
  const r = rig();
  const out = await r.sw.focus('Dev - ABC-1', { create: create(r, true) });
  assert.deepEqual([out.ok, out.how, out.message], [false, 'failed', 'newChat failed']);
  const again = await r.sw.focus('Dev - ABC-1', { create: create(r) });
  assert.equal(again.how, 'created', 'a failed creation is not remembered as pending');
});

// ---- T8: the pending-creation guard ------------------------------------------------------------------------------------------------

test('T8 a second focus right after the first settled returns pending and calls create NO second time', async () => {
  const r = rig();
  assert.equal((await r.sw.focus('Dev - ABC-1', { create: create(r) })).how, 'created');
  const second = await r.sw.focus('Dev - ABC-1', { create: create(r) });
  assert.deepEqual([second.ok, second.how], [true, 'pending']);
  assert.equal(created(r), 1);
});

test('T8 after PENDING_CREATE_MS it may create again; just under it, it may not', async () => {
  const r = rig();
  await r.sw.focus('Dev - ABC-1', { create: create(r) });
  r.clock.now += PENDING_CREATE_MS - 1;
  assert.equal((await r.sw.focus('Dev - ABC-1', { create: create(r) })).how, 'pending');
  r.clock.now += 1;
  assert.equal((await r.sw.focus('Dev - ABC-1', { create: create(r) })).how, 'created');
  assert.equal(created(r), 2);
});

test('T8 capture clears the pending state: the next focus switches to the recorded Uri instead of waiting', async () => {
  const r = rig();
  await r.sw.focus('Dev - ABC-1', { create: create(r) });
  assert.equal(r.sw.capture('Dev - ABC-1', token()), true);
  const out = await r.sw.focus('Dev - ABC-1', { create: create(r) });
  assert.equal(out.how, 'command');
  assert.equal(created(r), 1);
  // the pending mark itself is gone: with the record dropped by hand, the next click creates rather than waits
  r.store.remove('Dev - ABC-1');
  assert.equal((await r.sw.focus('Dev - ABC-1', { create: create(r) })).how, 'created');
});

test('T8 forget clears the pending state and the record: the next focus creates afresh', async () => {
  const r = rig();
  await r.sw.focus('Dev - ABC-1', { create: create(r) });
  r.sw.forget('Dev - ABC-1');
  assert.equal((await r.sw.focus('Dev - ABC-1', { create: create(r) })).how, 'created');
  record(r);
  assert.equal(r.sw.has('Dev - ABC-1'), true);
  r.sw.forget('Dev - ABC-1');
  assert.equal(r.sw.has('Dev - ABC-1'), false);
});

test('T8 a recorded Uri never calls create or newChat, however often it is clicked', async () => {
  const r = rig();
  record(r);
  for (let i = 0; i < 4; i++) await r.sw.focus('Dev - ABC-1', { create: create(r) });
  assert.equal(created(r), 0);
});

// ---- capture ------------------------------------------------------------------------------------------------------------------------

test('capture stores only a real Uri-like token; a changed Uri replaces the old one only for a chat J.O.B.S just opened', () => {
  const r = rig();
  for (const bad of [undefined, null, {}, { sessionResource: 'text' }, { sessionResource: { scheme: 1 } }, { sessionResource: { scheme: 'x', toString: () => 'other:thing' } }, { sessionResource: { toString: () => 'x:y' } }]) {
    assert.equal(r.sw.capture('Dev - ABC-1', bad), false, JSON.stringify(bad));
  }
  assert.equal(r.sw.has('Dev - ABC-1'), false);
  assert.equal(r.sw.capture('Dev - ABC-1', token()), true);
  assert.equal(r.store.get('Dev - ABC-1')!.uri, URI);
  assert.equal(r.sw.capture('Dev - ABC-1', token()), true, 'idempotent');
  assert.equal(r.sw.capture('Dev - ABC-1', token('vscode-chat-session://local/zzz')), false, 'another chat calling for the same item does not take its link');
  assert.equal(r.store.get('Dev - ABC-1')!.uri, URI);
  r.sw.expect('Dev - ABC-1');
  assert.equal(r.sw.capture('Dev - ABC-1', token('vscode-chat-session://local/zzz')), true);
  assert.equal(r.store.get('Dev - ABC-1')!.uri, 'vscode-chat-session://local/zzz', 'the chat J.O.B.S opened for it replaces the old one');
});

test('A chat is ONE item: filed under one, it is never filed under another; a handoff link needs the chat J.O.B.S opened', () => {
  const r = rig();
  assert.equal(r.sw.capture('Ad-Hoc #3', token()), true);
  assert.equal(r.sw.capture('Review - ABC-1', token()), false, 'an ad-hoc chat looking at a review does not become the review');
  assert.equal(r.sw.titleOfUri(URI), 'Ad-Hoc #3');
  const other = 'vscode-chat-session://local/new';
  assert.equal(r.sw.capture('Review - ABC-2', token(other), { needExpected: true }), false, 'nobody opened a chat for it');
  r.sw.expect('Review - ABC-2');
  assert.ok(r.sw.expecting('Review - ABC-2'));
  assert.equal(r.sw.capture('Review - ABC-2', token(other), { needExpected: true }), true);
  assert.equal(r.sw.expecting('Review - ABC-2'), false, 'used once');
  r.clock.now += 11 * 60_000;
  r.sw.expect('Review - ABC-3');
  r.clock.now += 11 * 60_000;
  assert.equal(r.sw.expecting('Review - ABC-3'), false, 'an expectation runs out');
});

test('sessionUriOf: scheme-prefixed text only', () => {
  assert.equal(sessionUriOf(token()), URI);
  assert.equal(sessionUriOf({ sessionResource: { scheme: 'file', toString: () => 'vscode:else' } }), undefined);
});

// ---- the memento store --------------------------------------------------------------------------------------------------------------

function memento(initial: Record<string, unknown> = {}): Memento & { data: Record<string, unknown> } {
  const data = { ...initial };
  return { data, get: <T>(k: string) => data[k] as T | undefined, update: (k, v) => void (data[k] = v) };
}

test('MementoChatStore roundtrips under jobs.chats.v1, removes, lists, and ignores an entry without a uri', () => {
  const m = memento();
  const s = new MementoChatStore(m);
  s.put({ title: 'Dev - ABC-1', uri: URI, lastSeen: 5 });
  s.put({ title: 'Review - PR-7', uri: 'vscode-chat-session://local/r', lastSeen: 6 });
  assert.ok(CHAT_STORE_KEY in m.data);
  assert.equal(new MementoChatStore(m).get('Dev - ABC-1')!.uri, URI, 'a new instance reads it back');
  assert.equal(s.all().length, 2);
  s.remove('Dev - ABC-1');
  assert.equal(s.get('Dev - ABC-1'), undefined);
  assert.equal(s.all().length, 1);
  const bad = new MementoChatStore(memento({ [CHAT_STORE_KEY]: { A: { title: 'A', uri: '', lastSeen: 1 }, B: { title: 'B', lastSeen: 1 }, C: { title: 'C', uri: URI, lastSeen: 1 } } }));
  assert.equal(bad.get('A'), undefined);
  assert.equal(bad.get('B'), undefined);
  assert.equal(bad.get('C')!.uri, URI);
  assert.deepEqual(bad.all().map((r) => r.title), ['C']);
  assert.deepEqual(new MementoChatStore(memento({ [CHAT_STORE_KEY]: 'garbage' })).all(), []);
});

// ---- M4 (real-window probe, 2026-10-19): a chat that is already open is focused in place, never moved by the new-group command

test('M4 a chat already open (its tab is there) is focused with vscode.open and the new-group command is NOT called', async () => {
  const r = rig({ tabs: ['Dev - ABC-1'] });
  record(r);
  const out = await r.sw.focus('Dev - ABC-1');
  assert.deepEqual(out, { ok: true, how: 'focus', title: 'Dev - ABC-1' });
  assert.deepEqual(r.calls, ['focus open']);
  assert.equal(r.calls.some((c) => c.includes(CMD_SIDE)), false, 'the new-group command would move the chat to another column');
});

test('M4 a chat whose recorded Uri is among the open tabs is open too, whatever its tab label says', async () => {
  const r = rig({ openUris: [URI] });
  record(r);
  const out = await r.sw.focus('Dev - ABC-1');
  assert.equal(out.how, 'focus');
  assert.equal(r.calls.some((c) => c.includes(CMD_SIDE)), false);
});

test('M4 a chat that is not open yet is opened with the new-group command, as before', async () => {
  const r = rig({ tabs: ['something else'] });
  record(r);
  const out = await r.sw.focus('Dev - ABC-1');
  assert.equal(out.how, 'command');
  assert.deepEqual(r.calls, [`exec ${CMD_SIDE} [{"resource":{"uri":"${URI}"}}]`]);
  assert.equal(r.calls.includes('focus open'), false);
});

test('M4 clicking an open chat again and again never moves it: every click is the in-place focus', async () => {
  const r = rig({ tabs: ['Dev - ABC-1'] });
  record(r);
  for (let i = 0; i < 3; i++) assert.equal((await r.sw.focus('Dev - ABC-1')).how, 'focus');
  assert.deepEqual(r.calls, ['focus open', 'focus open', 'focus open']);
});

test('M4 an open chat whose in-place focus fails falls back to activating its tab, then the rest of the chain', async () => {
  const a = rig({ tabs: ['Dev - ABC-1'], focusFails: true });
  record(a);
  assert.equal((await a.sw.focus('Dev - ABC-1')).how, 'tab');
  const b = rig({ tabs: ['Dev - ABC-1'], focusFails: true, activateOk: false });
  record(b);
  assert.equal((await b.sw.focus('Dev - ABC-1')).how, 'command', 'last resort: the new-group command');
});

test('M4 the chat-view target still uses the editor-group command then the sidebar (it works on an open chat)', async () => {
  const r = rig({ tabs: ['Dev - ABC-1'] });
  record(r);
  const out = await r.sw.focus('Dev - ABC-1', { target: 'chat-view' });
  assert.equal(out.how, 'view');
  assert.equal(r.calls.some((c) => c.includes(CMD_SIDE)), false);
});

test('titleOfUri / uriOf / forget: the reverse lookup a tool call uses to tell which item its chat is', () => {
  const r = rig();
  record(r, 'Ad-Hoc #4');
  assert.equal(r.sw.titleOfUri(URI), 'Ad-Hoc #4');
  assert.equal(r.sw.titleOfUri('vscode-chat-session://local/other'), undefined);
  assert.equal(r.sw.titleOfUri(undefined), undefined);
  assert.equal(r.sw.uriOf('Ad-Hoc #4'), URI);
  r.sw.forget('Ad-Hoc #4');
  assert.equal(r.sw.titleOfUri(URI), undefined);
});

import { sessionLinkOf } from './switch.js';

test('Caveats 2 and 6: an agent-host session is a session link; any other session is not', () => {
  assert.equal(sessionLinkOf('agent-host-copilotcli:/9097086c-e2f6-4b16-84b6-ab43268543a7'), 'agent-host-session://copilotcli/9097086c-e2f6-4b16-84b6-ab43268543a7');
  assert.equal(sessionLinkOf('agent-host-codex:///abc'), 'agent-host-session://codex/abc');
  assert.equal(sessionLinkOf('vscode-chat-session://local/abc123'), undefined);
  assert.equal(sessionLinkOf('agent-host-copilotcli:/a/b'), undefined, 'only a plain session id');
});

test('Caveat 6: in the Chat view target, an agent-host chat switches the open Chat view to its session (no editor beside, no move)', async () => {
  const r = rig();
  const AH = 'agent-host-copilotcli:/s-1';
  r.store.put({ title: 'Review - ABC-1', uri: AH, lastSeen: 0 });
  const out = await r.sw.focus('Review - ABC-1', { focusOnly: true, target: 'chat-view' });
  assert.deepEqual([out.ok, out.how], [true, 'view']);
  assert.deepEqual(r.calls, ['link agent-host-session://copilotcli/s-1']);
});

test('Caveat 6: a link no opener takes falls back to the old routes, and a local session never uses a link', async () => {
  const r = rig({ link: false });
  r.store.put({ title: 'Review - ABC-1', uri: 'agent-host-copilotcli:/s-1', lastSeen: 0 });
  const out = await r.sw.focus('Review - ABC-1', { focusOnly: true, target: 'chat-view' });
  assert.equal(out.ok, true);
  assert.equal(r.calls[0], 'link agent-host-session://copilotcli/s-1');
  assert.ok(r.calls.slice(1).every((c) => !c.startsWith('link')));
  const local = rig();
  record(local);
  await local.sw.focus('Dev - ABC-1', { focusOnly: true, target: 'chat-view' });
  assert.ok(!local.calls.some((c) => c.startsWith('link')));
  const side = rig();
  side.store.put({ title: 'Review - ABC-1', uri: 'agent-host-copilotcli:/s-1', lastSeen: 0 });
  await side.sw.focus('Review - ABC-1', { focusOnly: true, target: 'side-editor' });
  assert.ok(!side.calls.some((c) => c.startsWith('link')), 'the side-editor target keeps opening beside');
});

test('(updated on purpose): an archived chat is never unarchived: its link is dropped and the caller opens a new chat; a flag not written yet is still unarchived', async () => {
  const r = rig();
  const archive = { value: true as boolean | undefined };
  const unarchived: string[] = [];
  const sw = new ChatSwitcher(r.store, { ...portsOf(r), sessionArchived: async () => archive.value, unarchive: async (uri) => (unarchived.push(uri), true) }, () => r.clock.now);
  record(r, 'Review - ABC-1');
  const out = await sw.focus('Review - ABC-1', { focusOnly: true, target: 'chat-view' });
  assert.equal(out.ok, false, 'VS Code took the unarchive but the chat stayed hidden: a new chat instead');
  assert.match(out.message ?? '', /archived: a new chat is opened/);
  assert.deepEqual(unarchived, []);
  assert.equal(r.store.get('Review - ABC-1'), undefined, 'the link is dropped');
  assert.ok(!r.calls.some((c) => c.startsWith('link ')), 'the archived chat is not opened');
  // Not archived (or not written to disk yet): unarchiving changes nothing, so it is asked anyway.
  record(r, 'Review - ABC-1');
  archive.value = false;
  await sw.focus('Review - ABC-1', { focusOnly: true, target: 'chat-view' });
  assert.equal(unarchived.length, 1);
  assert.ok(r.store.get('Review - ABC-1'), 'the link stands');
  // A session VS Code does not list is never touched.
  archive.value = undefined;
  await sw.focus('Review - ABC-1', { focusOnly: true, target: 'chat-view' });
  assert.equal(unarchived.length, 1);
});

test('An archived chat that cannot be unarchived loses its link, so the caller opens a new chat', async () => {
  const r = rig();
  const sw = new ChatSwitcher(r.store, { ...portsOf(r), sessionArchived: async () => true, unarchive: async () => false }, () => r.clock.now);
  record(r, 'Review - ABC-1');
  const out = await sw.focus('Review - ABC-1', { focusOnly: true, target: 'chat-view' });
  assert.equal(out.ok, false);
  assert.match(out.message ?? '', /archived.*new chat/);
  assert.equal(r.store.get('Review - ABC-1'), undefined);
  assert.ok(!r.calls.some((c) => c.startsWith('link ')), 'the read-only chat is not opened');
  const made = await sw.focus('Review - ABC-1', { create: create(r) });
  assert.equal(made.how, 'created');
});

test('A chat opened a moment ago and archived before its first message (never recorded) no longer blocks: a new one opens', async () => {
  const r = rig();
  const listed = { value: undefined as { uri: string; archived: boolean } | undefined };
  const sw = new ChatSwitcher(r.store, { ...portsOf(r), titleSession: async () => listed.value }, () => r.clock.now);
  assert.equal((await sw.focus('Review - ABC-1', { create: create(r) })).how, 'created');
  r.clock.now += 10_000;
  // Not listed by VS Code yet: still the chat being opened, nothing is created twice.
  assert.equal((await sw.focus('Review - ABC-1', { create: create(r) })).how, 'pending');
  // Stopped and archived before its first J.O.B.S call: a new chat opens at once.
  listed.value = { uri: URI, archived: true };
  assert.equal((await sw.focus('Review - ABC-1', { create: create(r) })).how, 'created');
  assert.equal(created(r), 2);
});

test('A chat opened a moment ago that VS Code already lists, live, is recorded from there and shown', async () => {
  const r = rig();
  const sw = new ChatSwitcher(r.store, { ...portsOf(r), titleSession: async () => ({ uri: URI, archived: false }), sessionArchived: async () => false }, () => r.clock.now);
  await sw.focus('Review - ABC-1', { create: create(r) });
  r.clock.now += 10_000;
  const out = await sw.focus('Review - ABC-1', { create: create(r) });
  assert.equal(out.ok, true);
  assert.notEqual(out.how, 'pending');
  assert.equal(r.store.get('Review - ABC-1')!.uri, URI);
  assert.equal(created(r), 1);
});

test('A recorded chat that is archived: a caller that can create opens the new chat in the same click', async () => {
  const r = rig();
  const sw = new ChatSwitcher(r.store, { ...portsOf(r), sessionArchived: async () => true }, () => r.clock.now);
  record(r, 'Review - ABC-1');
  const out = await sw.focus('Review - ABC-1', { create: create(r) });
  assert.deepEqual([out.ok, out.how], [true, 'created']);
  assert.equal(created(r), 1);
});

// The session recorded on the item's handoff is used first; the title's own record is the fallback, and the newer link when they differ.
test('the handoff\'s session switches a chat the title has no record for; a differing title record (the newer link) wins', async () => {
  const r = rig();
  const SESSION = 'vscode-chat-session://local/fromhandoff';
  const out = await r.sw.focus('Dev - ABC-1', { focusOnly: true, uri: SESSION });
  assert.equal(out.ok, true);
  assert.deepEqual(r.calls, [`exec ${CMD_SIDE} [{"resource":{"uri":"${SESSION}"}}]`]);
  assert.equal(r.store.get('Dev - ABC-1')?.uri, SESSION, 'the switch files it under the title');
  const r2 = rig();
  record(r2);
  await r2.sw.focus('Dev - ABC-1', { focusOnly: true, uri: SESSION });
  assert.deepEqual(r2.calls, [`exec ${CMD_SIDE} [{"resource":{"uri":"${URI}"}}]`]);
});
