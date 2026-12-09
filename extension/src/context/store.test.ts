// Item 3: `master.json`. The master chat's state survives a window reload; a file that cannot be understood is repaired field
// by field or moved aside (never overwritten); a failed save never stops the chat. Real store over a memory port, and the real node
// port over a throwaway folder.

import '../testEnv.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, test } from 'node:test';
import { NO_REPORTS, setResilienceSink, type ResilienceEvent } from '../resilience/report.js';
import { setTunableSource } from '../resilience/tunables.js';
import { masterFile, nodeStatePort, nodeTranscripts } from './nodePort.js';
import { MasterStore, normalize } from './store.js';
import { MemoryStatePort, START } from './testRig.js';
import { emptyState, type MasterState } from './types.js';

afterEach(() => {
  setResilienceSink(NO_REPORTS);
  setTunableSource(undefined);
});

const reports = (): ResilienceEvent[] => {
  const out: ResilienceEvent[] = [];
  setResilienceSink({ report: (e) => void out.push(e) });
  return out;
};

function fresh(port = new MemoryStatePort(), now = () => START) {
  return { port, store: new MasterStore(port, now, 'w1') };
}

test('nothing on disk starts an empty master that will re-inject its state', () => {
  const { store } = fresh();
  const s = store.get();
  assert.equal(s.version, 1);
  assert.deepEqual([s.tickets, s.pending, s.decisions, s.handoffs, s.preferences, s.links, s.turnLog, s.compactions], [[], [], [], [], [], [], [], []]);
  assert.equal(s.injectPending, true);
  assert.equal(s.contextTokens, 0);
  assert.equal(s.windowSession, 'w1');
});

test('every change is saved, and a new store on the same file sees it all: the state survives a reload', () => {
  const { port, store } = fresh();
  store.setMode('po');
  store.setAutonomous(true);
  store.noteTicket('ABC-1', 'coding');
  store.addDecision('Use the small fix', 'less risk');
  store.addPreference('short answers');
  store.addLink('trace', '/t/1.json');
  store.logTurn('user', 'hello');
  store.setPending([{ id: 'p1', kind: 'approval', text: 'ABC-1: apply?', at: START }]);
  store.update((s) => {
    s.summary = { text: 'earlier chat', at: START, turns: 4 };
    s.floor = 6;
    s.anchor = '12:abc';
    s.contextTokens = 777;
    s.lastTicket = 'ABC-1';
    s.territory = 'acme/widget-api';
    s.handoffs.push({ id: 'h-1', role: 'reviewer', ticket: 'PR-12', status: 'done', startedAt: START, updatedAt: START, resumed: 2, report: 'ok', milestones: [{ name: 'm', at: START, note: '' }], transcript: '/t.md' });
  });
  assert.ok(port.writes >= 9);
  const again = new MasterStore(port, () => START + 5000, 'w2').get();
  assert.equal(again.mode, 'po');
  assert.equal(again.autonomous, true);
  assert.deepEqual(again.tickets.map((t) => [t.key, t.stage]), [['ABC-1', 'coding']]);
  assert.equal(again.decisions[0]!.reason, 'less risk');
  assert.deepEqual(again.preferences, ['short answers']);
  assert.equal(again.links[0]!.path, '/t/1.json');
  assert.equal(again.turnLog[0]!.text, 'hello');
  assert.equal(again.pending[0]!.id, 'p1');
  assert.deepEqual([again.summary?.text, again.summary?.turns, again.floor, again.anchor, again.contextTokens], ['earlier chat', 4, 6, '12:abc', 777]);
  assert.deepEqual([again.lastTicket, again.territory], ['ABC-1', 'acme/widget-api']);
  assert.deepEqual([again.handoffs[0]!.id, again.handoffs[0]!.resumed, again.handoffs[0]!.milestones.length], ['h-1', 2, 1]);
  // A reload always re-injects the state, and what was declined lasted one window session only.
  assert.equal(again.injectPending, true);
  assert.deepEqual(again.declined, []);
  assert.equal(again.windowSession, 'w2');
});

test('a reload re-injects even when the saved file said it had already been injected', () => {
  const port = new MemoryStatePort();
  const saved = { ...emptyState(START, 'm1'), injectPending: false, declined: ['near-cap'] };
  port.text = JSON.stringify(saved);
  const s = new MasterStore(port, () => START, 'w9').get();
  assert.equal(s.injectPending, true);
  assert.deepEqual(s.declined, []);
});

test('an old or hand-edited file is repaired field by field and never breaks the chat', () => {
  const messy = {
    sessionId: 7,
    createdAt: 'yesterday',
    lastActiveAt: Number.NaN,
    mode: 'banana',
    autonomous: 'yes',
    tickets: [{ key: 'ABC-1', stage: 'coding', at: 1 }, { key: 5 }, 'x', null, { key: 'ABC-2' }],
    pending: [{ id: 'p', kind: 'approval', text: 't', at: 1 }, { id: 'q' }],
    decisions: [{ at: 1, text: 'a', reason: 'b' }, { reason: 'no text' }],
    handoffs: [{ id: 'h', role: 'reviewer', ticket: 'PR-1', status: 'done', startedAt: 1, updatedAt: 1, resumed: 'twice', report: 42, milestones: 'none', transcript: null }, { id: 'bad' }],
    preferences: ['ok', 3, null],
    links: [{ label: 'a', path: '/p' }, { label: 'no path' }],
    summary: { text: 5 },
    floor: -4,
    anchor: 9,
    historyLen: -1,
    lastHash: null,
    contextTokens: -50,
    turnLog: [{ at: 1, role: 'user', text: 'hi' }, { at: 1, role: 'system', text: 'no' }, { at: 'x', role: 'user', text: 'no' }],
    compactions: [{ at: 1, before: {} }, { at: 2 }, 'x'],
    territory: 12,
    lastTicket: ['ABC-1'],
  };
  const s = normalize(messy, START, 'm-new');
  assert.equal(s.sessionId, 'm-new');
  assert.equal(s.createdAt, START);
  assert.equal(s.lastActiveAt, START);
  assert.equal(s.mode, undefined);
  assert.equal(s.autonomous, false, 'only `true` counts');
  assert.deepEqual(s.tickets.map((t) => t.key), ['ABC-1']);
  assert.deepEqual(s.pending.map((p) => p.id), ['p']);
  assert.equal(s.decisions.length, 1);
  assert.equal(s.handoffs.length, 1);
  assert.deepEqual([s.handoffs[0]!.resumed, s.handoffs[0]!.report, s.handoffs[0]!.milestones, s.handoffs[0]!.transcript], [0, '', [], '']);
  assert.deepEqual(s.preferences, ['ok']);
  assert.deepEqual(s.links.map((l) => l.path), ['/p']);
  assert.equal(s.summary, undefined);
  assert.deepEqual([s.floor, s.historyLen, s.contextTokens, s.anchor, s.lastHash], [0, 0, 0, '', '']);
  assert.deepEqual(s.turnLog.map((t) => t.text), ['hi']);
  assert.equal(s.compactions.length, 1);
  assert.deepEqual([s.territory, s.lastTicket], [undefined, undefined]);
  assert.equal(s.version, 1);
});

test('a state that is not an object starts empty', () => {
  for (const raw of [null, 5, 'text', [1, 2], undefined]) assert.deepEqual(normalize(raw, START, 'm').tickets, []);
});

test('an old file with contextChars (before tokens) simply starts from 0 tokens', () => {
  const old = { ...emptyState(START, 'm1'), contextChars: 90_000 } as Record<string, unknown>;
  delete old.contextTokens;
  const s = normalize(old, START, 'm');
  assert.equal(s.contextTokens, 0);
  assert.equal('contextChars' in s, false);
});

test('a file that is not JSON is moved aside (never overwritten) and a fresh state starts', () => {
  const port = new MemoryStatePort();
  port.text = '{"version":1,"tickets":[{"key":';
  const s = new MasterStore(port, () => START, 'w1');
  assert.equal(port.quarantined.length, 1);
  assert.match(port.quarantined[0]!, /JSON|Unexpected|end/i);
  assert.deepEqual(s.get().tickets, []);
  assert.equal(port.writes, 0, 'nothing was written over the evidence');
});

test('a file that cannot be read starts fresh, writes nothing, and says so in a report', () => {
  const out = reports();
  const port = new MemoryStatePort();
  port.readError = new Error('EBUSY: resource busy');
  const store = new MasterStore(port, () => START, 'w1');
  assert.deepEqual(store.get().tickets, []);
  assert.equal(port.quarantined.length, 0, 'it exists; it is not moved when it merely could not be read');
  assert.equal(out.length, 1);
  assert.equal(out[0]!.kind, 'storage_write_retry');
  assert.equal(out[0]!.subject, 'master state');
  assert.match(out[0]!.sample!, /unreadable: EBUSY/);
});

test('a save that fails keeps the state in memory, tells the listeners and never throws into the chat', () => {
  const { port, store } = fresh();
  let heard = 0;
  store.onChange(() => void heard++);
  port.writeError = new Error('ENOSPC');
  assert.doesNotThrow(() => store.noteTicket('ABC-1', 'planned'));
  assert.equal(store.get().tickets.length, 1);
  assert.equal(heard, 1);
  port.writeError = undefined;
  store.noteTicket('ABC-2', 'planned');
  assert.equal(JSON.parse(port.text!).tickets.length, 2, 'the next save carries everything');
});

test('a listener that throws does not break a save; unsubscribing works', () => {
  const { store } = fresh();
  let n = 0;
  store.onChange(() => { throw new Error('bad listener'); });
  const off = store.onChange(() => void n++);
  store.touch();
  assert.equal(n, 1);
  off();
  store.touch();
  assert.equal(n, 1);
});

test('tickets: one entry per key, newest stage wins, the last 12 are kept', () => {
  const { store } = fresh();
  store.noteTicket('ABC-1', 'planned');
  store.noteTicket('ABC-1', 'coding');
  assert.deepEqual(store.get().tickets.map((t) => t.stage), ['coding']);
  for (let i = 2; i <= 20; i++) store.noteTicket(`ABC-${i}`, 'planned');
  assert.equal(store.get().tickets.length, 12);
  assert.equal(store.get().tickets.at(-1)!.key, 'ABC-20');
  store.dropTicket('ABC-20');
  assert.ok(!store.get().tickets.some((t) => t.key === 'ABC-20'));
});

test('the decisions log keeps the newest context.decisionsMax, and cuts long text', () => {
  setTunableSource((k) => (k === 'context.decisionsMax' ? 5 : undefined));
  const { store } = fresh();
  for (let i = 1; i <= 8; i++) store.addDecision(`decision ${i}`, 'because');
  assert.deepEqual(store.get().decisions.map((d) => d.text), ['decision 4', 'decision 5', 'decision 6', 'decision 7', 'decision 8']);
  store.addDecision('x'.repeat(500), 'y'.repeat(500));
  assert.equal(store.get().decisions.at(-1)!.text.length, 240);
  assert.equal(store.get().decisions.at(-1)!.reason.length, 240);
});

test('preferences and links: no blanks, no duplicates, bounded', () => {
  const { store } = fresh();
  store.addPreference('  short  ');
  store.addPreference('short');
  store.addPreference('   ');
  assert.deepEqual(store.get().preferences, ['short']);
  for (let i = 0; i < 20; i++) store.addPreference(`p${i}`);
  assert.equal(store.get().preferences.length, 12);
  store.addLink('a', '/same');
  store.addLink('b', '/same');
  assert.equal(store.get().links.filter((l) => l.path === '/same').length, 1);
});

test('the turn log keeps the newest context.turnLogMax turns, each cut to context.turnLogChars, whitespace flattened', () => {
  setTunableSource((k) => (k === 'context.turnLogMax' ? 10 : k === 'context.turnLogChars' ? 200 : undefined));
  const { store } = fresh();
  for (let i = 1; i <= 14; i++) store.logTurn(i % 2 ? 'user' : 'assistant', `turn   ${i}\n\nline`);
  const log = store.get().turnLog;
  assert.equal(log.length, 10);
  assert.equal(log[0]!.text, 'turn 5 line');
  store.logTurn('user', 'z'.repeat(1000));
  assert.equal(store.get().turnLog.at(-1)!.text.length, 200);
  const before = store.get().turnLog.length;
  store.logTurn('user', '   \n ');
  assert.equal(store.get().turnLog.length, before, 'a blank turn is not logged');
});

test('setPending writes only when something changed; setAutonomous likewise', () => {
  const { port, store } = fresh();
  const item = { id: 'p1', kind: 'decision' as const, text: 't', at: 1 };
  store.setPending([item]);
  const n = port.writes;
  store.setPending([item]);
  store.setAutonomous(false);
  assert.equal(port.writes, n);
  store.setAutonomous(true);
  assert.equal(port.writes, n + 1);
  store.setPending(Array.from({ length: 30 }, (_, i) => ({ ...item, id: `p${i}` })));
  assert.equal(store.get().pending.length, 20);
});

test('declining: only real triggers, once each; a new window session forgets them and asks for re-injection', () => {
  const { store } = fresh();
  store.declineTrigger('topic-shift');
  store.declineTrigger('topic-shift');
  store.declineTrigger('not-a-trigger' as never);
  assert.deepEqual(store.get().declined, ['topic-shift']);
  store.update((s) => void (s.injectPending = false));
  store.beginWindowSession('w2');
  assert.deepEqual(store.get().declined, []);
  assert.equal(store.get().injectPending, true);
  assert.equal(store.get().windowSession, 'w2');
});

// ---- the real node port, on a real folder -----------------------------------------------------------------------

test('the node port: master.json is written under <storage>/context, read back, and an unreadable one is moved aside', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-master-'));
  try {
    const store = new MasterStore(nodeStatePort(dir), () => START, 'w1');
    store.noteTicket('ABC-1', 'planned');
    const file = masterFile(dir);
    assert.equal(file, path.join(dir, 'context', 'master.json'));
    assert.equal((JSON.parse(fs.readFileSync(file, 'utf8')) as MasterState).tickets[0]!.key, 'ABC-1');
    assert.equal(new MasterStore(nodeStatePort(dir), () => START, 'w2').get().tickets[0]!.key, 'ABC-1');
    fs.writeFileSync(file, '{ not json');
    const reborn = new MasterStore(nodeStatePort(dir), () => START, 'w3');
    assert.deepEqual(reborn.get().tickets, []);
    const aside = fs.readdirSync(path.join(dir, 'context')).filter((f) => f.startsWith('master.json.corrupt-'));
    assert.equal(aside.length, 1, 'the unreadable file is kept as evidence');
    assert.equal(fs.readFileSync(path.join(dir, 'context', aside[0]!), 'utf8'), '{ not json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handoff transcripts: one file per id under context/handoffs, appended to, with a bounded newest-part tail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-transcripts-'));
  try {
    const t = nodeTranscripts(dir);
    assert.equal(t.path('h-reviewer-PR-12-abc'), path.join(dir, 'context', 'handoffs', 'h-reviewer-PR-12-abc.md'));
    assert.equal(t.path('../evil/id'), path.join(dir, 'context', 'handoffs', '.._evil_id.md'), 'an id cannot leave the folder');
    t.append('h-1', 'first\n');
    t.append('h-1', 'second\n');
    assert.equal(fs.readFileSync(t.path('h-1'), 'utf8'), 'first\nsecond\n');
    assert.equal(t.tail('h-1', 1000), 'first\nsecond\n');
    assert.equal(t.tail('h-1', 7), '[earlier part left out]\nsecond\n');
    assert.equal(t.tail('h-1', 0), '');
    assert.equal(t.tail('missing', 100), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
