// Mutation-killing tests for src/context/{session,store,template,cap}.ts (see mutation/REPORT.md for the survivors left, each justified there).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { countOrEstimate } from '../../src/context/cap';
import { hashText, MasterSession } from '../../src/context/session';
import { normalize } from '../../src/context/store';
import { DEFAULT_CONTEXT_TEMPLATE, injectionBlock, stateHeader, templateValues } from '../../src/context/template';
import { chatTurn, makeRig, MemoryStatePort, START } from '../../src/context/testRig';
import { emptyState } from '../../src/context/types';
import { setTunableSource } from '../../src/resilience/tunables';

afterEach(() => setTunableSource(undefined));
const MIN = 60_000;
const NL = String.fromCharCode(10);

// ---- cap -----------------------------------------------------------------------------------------------------------------

test('a token count of infinity is not believed', async () => {
  assert.equal(await countOrEstimate({ countTokens: async () => Number.POSITIVE_INFINITY }, 'abcdefgh'), 2);
});

// ---- session ---------------------------------------------------------------------------------------------------------------

test('the fingerprint of a turn is a fixed FNV-1a value, over every character and nothing more', () => {
  assert.equal(hashText('abc'), '3:1a47e90b');
  assert.equal(hashText(''), '0:811c9dc5');
});

test('the state block reads the saved mode when none is given', async () => {
  const rig = makeRig();
  rig.store.setMode('po');
  assert.match(await rig.session.stateBlock(), /PO mode\. Autonomous/);
});

test('the activation blocks only the handoffs that were running, whatever else is listed, and keeps the report bounded', () => {
  const rig = makeRig();
  const h = (id: string, status: 'running' | 'done', report = '') => ({ id, role: 'checker' as const, ticket: 'ABC-1', status, startedAt: 1, updatedAt: 1, resumed: 0, report, milestones: [], transcript: '' });
  rig.store.update((s) => void s.handoffs.push(h('a', 'done', 'finished'), h('b', 'running', 'x'.repeat(900))));
  rig.session.activate('w2');
  const [a, b] = rig.store.get().handoffs;
  assert.deepEqual([a!.status, a!.report], ['done', 'finished']);
  assert.equal(b!.status, 'blocked');
  assert.ok(b!.report.length <= 600);
  assert.match(b!.report, /^x/);
});

test('the replay floor is used when the history is exactly as long as the floor', () => {
  const rig = makeRig();
  const hist = [{ role: 'user' as const, text: 'q1' }, { role: 'assistant' as const, text: 'a1' }];
  rig.store.update((s) => {
    s.floor = 2;
    s.anchor = hashText('a1');
  });
  assert.equal(rig.session.floorFor(hist), 2);
});

test('an idle return needs something said before, and more than the idle limit', async () => {
  const fresh = makeRig();
  fresh.clock.t += 5 * 60 * MIN;
  await fresh.session.begin({ prompt: 'hello', history: [] });
  assert.ok(!fresh.trace.some((l) => /cold resume/.test(l)), 'nothing was said before, so nothing is resumed');
  const rig = makeRig();
  await chatTurn(rig, 'one');
  const last = rig.store.get().lastActiveAt;
  rig.store.update((s) => void (s.injectPending = true));
  rig.clock.t = last + 120 * MIN;
  await rig.session.begin({ prompt: 'two', history: rig.history });
  assert.ok(!rig.trace.some((l) => /cold resume/.test(l)), 'exactly the limit is not past it');
  rig.store.update((s) => void (s.injectPending = true));
  rig.clock.t = last + 120 * MIN + 1;
  await rig.session.begin({ prompt: 'three', history: rig.history });
  assert.ok(rig.trace.some((l) => /cold resume/.test(l)));
});

test('what a turn began with is what a compaction folds up to', async () => {
  const rig = makeRig();
  const hist = [{ role: 'user' as const, text: 'q1' }, { role: 'assistant' as const, text: 'a1' }];
  await rig.session.begin({ prompt: 'q2', history: hist });
  assert.deepEqual(rig.session.seenTurns(), { len: 2, hash: hashText('a1') });
  const reborn = makeRig({ port: rig.port });
  rig.store.update((s) => {
    s.historyLen = 6;
    s.lastHash = 'x';
  });
  const again = new MasterSession(rig.session.deps);
  assert.deepEqual(again.seenTurns(), { len: 6, hash: 'x' }, 'before any turn the saved figures stand');
  void reborn;
});

test('the mode a turn names is the mode in the state; one that is not dev or po is ignored', async () => {
  const rig = makeRig();
  rig.store.setMode('po');
  assert.match((await rig.session.begin({ prompt: 'a', history: [], mode: 'dev' })).context, /Dev mode/);
  rig.store.update((s) => void (s.injectPending = true));
  rig.store.setMode('dev');
  assert.match((await rig.session.begin({ prompt: 'a', history: [], mode: 'po' })).context, /PO mode/);
  rig.store.update((s) => void (s.injectPending = true));
  rig.store.setMode('po');
  assert.match((await rig.session.begin({ prompt: 'a', history: [], mode: 'banana' })).context, /PO mode/);
});

test('the autonomous state is saved at the start of a turn', async () => {
  const rig = makeRig();
  rig.flags.autonomous = true;
  await rig.session.begin({ prompt: 'a', history: [] });
  assert.equal(rig.store.get().autonomous, true);
});

test('the token cache keeps 2001 texts and starts over after that', async () => {
  const rig = makeRig();
  for (let i = 0; i < 2001; i++) await rig.session.tokensOf(`text number ${i}`);
  const before = rig.counted.length;
  await rig.session.tokensOf('text number 0');
  assert.equal(rig.counted.length, before, 'still cached');
  await rig.session.tokensOf('text number 2001');
  await rig.session.tokensOf('text number 0');
  assert.equal(rig.counted.length, before + 2, 'cleared once it passed 2000');
});

test('the turn is logged trimmed, a bare command included; an answer of blanks counts as none', async () => {
  const rig = makeRig();
  await chatTurn(rig, '', { command: 'compact', answer: '   ' });
  const log = rig.store.get().turnLog;
  assert.deepEqual(log.map((t) => t.text), ['/compact']);
  assert.equal(rig.store.get().historyLen, 1, 'one turn counted: the answer had nothing');
  assert.equal(rig.store.get().lastHash, hashText('/compact'));
  await chatTurn(rig, 'q', { answer: 'a' });
  assert.equal(rig.store.get().lastHash, hashText('a'));
  const empty = makeRig();
  await chatTurn(empty, 'q', { answer: '' });
  assert.equal(empty.store.get().historyLen, 1);
});

test('a mode that is not dev or po is not kept', async () => {
  const rig = makeRig();
  await chatTurn(rig, 'q', { mode: 'banana' as never });
  assert.equal(rig.store.get().mode, undefined);
});

test('a hook that fails does not fail the turn, and is traced', async () => {
  const rig = makeRig();
  rig.session.hooks.end = async () => {
    throw new Error('boom');
  };
  const r = await chatTurn(rig, 'q');
  assert.equal(r.follow, undefined);
  assert.ok(rig.trace.some((l) => /compaction check failed: boom/.test(l)));
});

test('the readout has no percent for a cap that is not positive', async () => {
  const rig = makeRig({ cap: -5 });
  await chatTurn(rig, 'q');
  assert.equal(rig.session.readout().pct, undefined);
  const zero = makeRig({ cap: 0 });
  await chatTurn(zero, 'q');
  assert.equal(zero.session.readout().pct, undefined);
});

test('without the stages hooked on, the session still works and says what is not available', async () => {
  const rig = makeRig();
  const bare = new MasterSession(rig.session.deps);
  assert.equal(await bare.end({ prompt: 'q', history: [], answer: 'a', kind: 'answered' }), undefined);
  assert.equal(await bare.busyReason(), undefined);
  bare.endThread('h', { prompt: 'x', answer: 'y' });
  assert.deepEqual(await bare.compactNow(), { markdown: 'Compaction is not available in this window.', buttons: [] });
  assert.deepEqual(await bare.handoff('dev ABC-1 x', async () => ''), { markdown: 'Handoffs are not available in this window.', buttons: [] });
  assert.equal(await bare.openThread({ id: 'h' }), 'Handoff chats are not available in this window.');
  const d = await bare.describe();
  assert.ok(d.markdown.startsWith('**This @jobs chat.**'));
  assert.ok(!d.markdown.includes('Stryker'));
  await bare.begin({ prompt: 'q', history: [] });
});

test('the hooks of a composed session are called by the session', async () => {
  const rig = makeRig();
  rig.store.update((s) => void s.handoffs.push({ id: 'h-1', role: 'reviewer', ticket: 'PR-1', status: 'done', startedAt: 1, updatedAt: 1, resumed: 0, report: 'r', milestones: [], transcript: '/t' }));
  rig.ask.script['context-summary'] = () => ({ ok: true, text: 'S' });
  await chatTurn(rig, 'something to fold');
  assert.match((await rig.session.compactNow()).markdown, /^Compacted/);
  assert.match((await rig.session.handoff('nonsense', async () => '')).markdown, /Give a role first/);
  const view = await rig.session.openThread({ id: 'h-1' });
  assert.equal(typeof view, 'object');
  rig.session.endThread('h-1', { prompt: 'approve it', answer: 'ok' });
  assert.equal(rig.store.get().handoffs[0]!.chat?.turns, 1);
});

test('/context previews a long summary at 500 characters and the newest four handoffs, newest first, each with its button', async () => {
  const rig = makeRig();
  const mk = (n: number) => ({ id: `h-${n}`, role: 'checker' as const, ticket: `ABC-${n}`, status: 'done' as const, startedAt: n, updatedAt: n, resumed: 0, report: 'r', milestones: [], transcript: '/t' });
  rig.store.update((s) => {
    s.handoffs.push(mk(1), mk(2), mk(3), mk(4), mk(5));
    s.summary = { text: 'y'.repeat(501), at: 1, turns: 1 };
  });
  const long = await rig.session.describe();
  assert.match(long.markdown, new RegExp(`${'y'.repeat(500)}\\.\\.\\.`));
  assert.ok(!long.markdown.includes('y'.repeat(501)));
  assert.deepEqual(long.buttons.filter((b) => b.command === 'jobs.openHandoff').map((b) => b.arguments), [['h-5'], ['h-4'], ['h-3'], ['h-2']]);
  rig.store.update((s) => void (s.summary = { text: 'y'.repeat(500), at: 1, turns: 1 }));
  const exact = await rig.session.describe();
  assert.ok(exact.markdown.includes('y'.repeat(500)) && !exact.markdown.includes('y'.repeat(500) + '...'));
});

// ---- store -----------------------------------------------------------------------------------------------------------------

test('every list in a saved file that is not a list is empty, not a string in a list', () => {
  const s = normalize({ tickets: 'x', pending: 'x', decisions: 'x', handoffs: 'x', preferences: 'x', links: 'x', turnLog: 'x', compactions: 'x' }, START, 'm');
  for (const k of ['tickets', 'pending', 'decisions', 'handoffs', 'preferences', 'links', 'turnLog', 'compactions'] as const) assert.deepEqual(s[k], [], k);
});

test('each item is kept only with the fields it needs, of the right kind', () => {
  const s = normalize(
    {
      mode: 'dev',
      turnLog: [{ at: 1, role: 'assistant', text: 'ok' }, { at: 1, role: 'user', text: 5 }],
      tickets: [{ key: 5, stage: 'x' }, { key: 'ABC-1', stage: 'x' }],
      pending: [{ id: 5, text: 't' }, { id: 'p' }, { id: 'p2', text: 't' }],
      handoffs: [{ id: 5, role: 'r', ticket: 't' }, { id: 'a', role: 5, ticket: 't' }, { id: 'a', role: 'r', ticket: 5 }, { id: 'a' }, { id: 'ok', role: 'r', ticket: 't' }],
      compactions: [{ at: 'x', before: {} }, { at: 1, before: 5 }, 5, { at: 1, before: {} }],
      decisions: [{ text: 5 }, { text: 'ok' }],
    },
    START,
    'm',
  );
  assert.equal(s.mode, 'dev');
  assert.deepEqual(s.turnLog.map((t) => t.role), ['assistant']);
  assert.deepEqual(s.tickets.map((t) => t.key), ['ABC-1']);
  assert.deepEqual(s.pending.map((p) => p.id), ['p2']);
  assert.deepEqual(s.handoffs.map((h) => h.id), ['ok']);
  assert.equal(s.compactions.length, 1);
  assert.deepEqual(s.decisions.map((d) => d.text), ['ok']);
});

test('a store with no file does not move anything aside; touch() records the time; dropTicket keeps the others', () => {
  const port = new MemoryStatePort();
  const rig = makeRig({ port });
  assert.deepEqual(port.quarantined, []);
  rig.clock.t += 5000;
  rig.store.touch();
  assert.equal(rig.store.get().lastActiveAt, START + 5000);
  rig.store.noteTicket('ABC-1', 'a');
  rig.store.noteTicket('ABC-2', 'b');
  rig.store.dropTicket('ABC-1');
  assert.deepEqual(rig.store.get().tickets.map((t) => t.key), ['ABC-2']);
});

test('long text is cut where it is stored: preferences at 240, links at 30, the turn log flattened and trimmed', () => {
  const rig = makeRig();
  rig.store.addPreference('p'.repeat(300));
  assert.equal(rig.store.get().preferences[0]!.length, 240);
  rig.store.addLink('a', '/same');
  rig.store.addLink('b', '/other');
  assert.equal(rig.store.get().links.length, 2, 'a different path is a different link');
  for (let i = 0; i < 35; i++) rig.store.addLink('l', `/p${i}`);
  assert.equal(rig.store.get().links.length, 30);
  assert.equal(rig.store.get().links.at(-1)!.path, '/p34');
  rig.store.logTurn('user', '  hello   there  ');
  assert.equal(rig.store.get().turnLog[0]!.text, 'hello there');
  rig.store.logTurn('user', '   ');
  assert.equal(rig.store.get().turnLog.length, 1, 'a blank turn is not logged');
});

// ---- template ---------------------------------------------------------------------------------------------------------------

test('how long ago is worded as just now, minutes, and hours', () => {
  const s = emptyState(START, 'm');
  const at = (minsAgo: number) => templateValues({ ...s, tickets: [{ key: 'ABC-1', stage: 'x', at: START }] }, { budget: '' }, START + minsAgo * MIN).TICKETS;
  assert.match(at(0.4), /\(just now\)/);
  assert.match(at(1), /\(1 min ago\)/);
  assert.match(at(89), /\(89 min ago\)/);
  assert.match(at(90), /\(2 h ago\)/);
  assert.match(at(180), /\(3 h ago\)/);
});

test('the links field shows the newest six, and the handoff entries the newest eight that have a report', () => {
  const rig = makeRig();
  for (let i = 0; i < 8; i++) rig.store.addLink(`l${i}`, `/p${i}`);
  const v = templateValues(rig.store.get(), { budget: '' }, START);
  assert.deepEqual(v.LINKS.split(NL), ['- l2: /p2', '- l3: /p3', '- l4: /p4', '- l5: /p5', '- l6: /p6', '- l7: /p7']);
  const mk = (n: number, report: string) => ({ id: `h-${n}`, role: 'checker' as const, ticket: `ABC-${n}`, status: 'done' as const, startedAt: 1, updatedAt: 1, resumed: 0, report, milestones: [], transcript: `/t${n}` });
  rig.store.update((s) => void s.handoffs.push(...Array.from({ length: 10 }, (_, i) => mk(i, `report ${i}`)), mk(99, '')));
  const block = stateHeaderBlock(rig);
  assert.ok(!block.includes('report 0') && !block.includes('report 1)') && block.includes('report 2') && block.includes('report 9'));
  assert.ok(!block.includes('ABC-99'), 'a handoff with no report yet has no entry');
  const none = makeRig();
  none.store.update((s) => void s.handoffs.push(mk(1, '')));
  assert.ok(!stateHeaderBlock(none).includes('Handoff entries'));
});

function stateHeaderBlock(rig: ReturnType<typeof makeRig>): string {
  return injectionBlock(rig.store.get(), { budget: 'b' }, DEFAULT_CONTEXT_TEMPLATE, START);
}

test('the one-line header counts only the handoffs in flight, and says PO or Dev', () => {
  const rig = makeRig();
  const mk = (id: string, status: 'running' | 'done') => ({ id, role: 'checker' as const, ticket: 'ABC-1', status, startedAt: 1, updatedAt: 1, resumed: 0, report: '', milestones: [], transcript: '' });
  rig.store.update((s) => void s.handoffs.push(mk('a', 'running'), mk('b', 'done'), mk('c', 'done')));
  assert.match(stateHeader(rig.store.get(), { budget: '', mode: 'po' }), /^Master: PO mode; no open tickets; 1 handoff\(s\) in flight; 0 pending\.$/);
  assert.match(stateHeader(rig.store.get(), { budget: '', mode: 'dev' }), /^Master: Dev mode/);
});

// ---- D3 (2026-10-16): the work-change hook, called from a handoff or a link --------------------------------------------------

const entry = (id: string, role: 'dev-writer' | 'checker' | 'reviewer' | 'po-refiner' | 'docs', ticket: string) => ({ id, role, ticket, status: 'done' as const, startedAt: 1, updatedAt: 1, resumed: 0, report: '', milestones: [], transcript: '/t.md' });

test('without a work-change hook neither a link nor a handoff fails', async () => {
  const rig = makeRig();
  const bare = new MasterSession(rig.session.deps);
  rig.store.update((s) => void s.handoffs.push(entry('h-1', 'dev-writer', 'ABC-1')));
  bare.noteAdhocLinked('ABC-1');
  assert.match((await bare.handoff('reviewer ABC-1 review it', async () => 'DONE')).markdown, /not available/);
  rig.store.update((s) => void (s.lastTicket = 'ABC-1'));
  assert.match((await bare.handoff('reviewer ABC-2 review it', async () => 'DONE')).markdown, /not available/);
});

test('a handoff that cannot be read changes nothing, and the handoff list is left in its order', async () => {
  const rig = makeRig();
  const calls: string[] = [];
  rig.session.hooks.workChange = (reason) => void calls.push(reason);
  rig.store.update((s) => {
    s.lastTicket = 'ABC-1';
    s.handoffs.push(entry('h-1', 'dev-writer', 'ABC-1'), entry('h-2', 'checker', 'ABC-1'), entry('h-3', 'docs', 'ABC-1'));
  });
  await rig.session.handoff('banana', async () => 'DONE');
  await rig.session.handoff('checker ABC-1 run the checks', async () => 'DONE');
  assert.deepEqual(calls, []);
  assert.deepEqual(rig.store.get().handoffs.map((h) => h.id).slice(0, 3), ['h-1', 'h-2', 'h-3']);
});

test('the role families: dev-writer, checker and docs are Dev, reviewer is Review, po-refiner is PO', async () => {
  const roles = ['dev-writer', 'checker', 'docs', 'reviewer', 'po-refiner'] as const;
  const family = (r: string): string => (r === 'reviewer' ? 'Review' : r === 'po-refiner' ? 'PO' : 'Dev');
  for (const from of roles) {
    for (const to of roles) {
      const rig = makeRig();
      const calls: string[] = [];
      rig.session.hooks.workChange = (reason, key) => void calls.push(`${reason}|${key}`);
      rig.store.update((s) => void s.handoffs.push(entry('h-1', from, 'ABC-1')));
      await rig.session.handoff(`${to} ABC-1 do it`, async () => 'DONE');
      const want = family(from) === family(to) ? [] : [`role switched from ${family(from)} to ${family(to)} on ABC-1|ABC-1`];
      assert.deepEqual(calls, want, `${from} to ${to}`);
    }
  }
});

test('the role of an earlier handoff on ANOTHER ticket is not compared, and the ticket change is told instead', async () => {
  const rig = makeRig();
  const calls: string[] = [];
  rig.session.hooks.workChange = (reason) => void calls.push(reason);
  rig.store.update((s) => {
    s.lastTicket = 'ABC-1';
    s.handoffs.push(entry('h-1', 'reviewer', 'ABC-1'));
  });
  await rig.session.handoff('dev-writer ABC-2 do it', async () => 'DONE');
  assert.deepEqual(calls, ['ticket key changed from ABC-1 to ABC-2']);
  const same = makeRig();
  const none: string[] = [];
  same.session.hooks.workChange = (reason) => void none.push(reason);
  same.store.update((s) => void (s.lastTicket = 'ABC-1'));
  await same.session.handoff('dev-writer ABC-1 do it', async () => 'DONE');
  assert.deepEqual(none, [], 'the same ticket, no earlier handoff: no change');
  const fresh = makeRig();
  const unset: string[] = [];
  fresh.session.hooks.workChange = (reason) => void unset.push(reason);
  await fresh.session.handoff('dev-writer ABC-1 do it', async () => 'DONE');
  assert.deepEqual(unset, [], 'no ticket yet: nothing to change from');
});

test('the LATEST handoff on the ticket is the one compared', async () => {
  const rig = makeRig();
  const calls: string[] = [];
  rig.session.hooks.workChange = (reason) => void calls.push(reason);
  rig.store.update((s) => void s.handoffs.push(entry('h-1', 'reviewer', 'ABC-1'), entry('h-2', 'dev-writer', 'ABC-1')));
  await rig.session.handoff('checker ABC-1 run the checks', async () => 'DONE');
  assert.deepEqual(calls, [], 'the latest was dev-writer, so a checker is the same family');
});
