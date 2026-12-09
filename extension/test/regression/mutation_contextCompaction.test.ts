// Mutation-killing tests for src/context/compaction.ts and learnPort.ts (see mutation/REPORT.md for the survivors left, each justified there).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mechanicalSummary } from '../../src/context/compaction';
import { sidecarLearnPort } from '../../src/context/learnPort';
import { chatTurn, FakeLearnSidecar, makeRig, modelSummary, triggerOf, type Rig } from '../../src/context/testRig';
import { NO_REPORTS, setResilienceSink } from '../../src/resilience/report';
import { setTunableSource } from '../../src/resilience/tunables';

afterEach(() => {
  setResilienceSink(NO_REPORTS);
  setTunableSource(undefined);
});
const HOUR = 3_600_000;

// A topic shift is the scope guard's "New topic?" question, not a compaction trigger. These cases use the delivered-ticket
// boundary, which is deterministic, wherever they used a ticket-key change before.
const deliver = (rig: Rig, key: string): void => rig.store.noteTicket(key, 'delivered (PR opened)');

async function started(over: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
  const rig = makeRig(over);
  rig.ask.script['context-summary'] = modelSummary('S');
  await chatTurn(rig, 'please work on ABC-1');
  return rig;
}

test('after a reload only the tickets that were really delivered are not a new boundary', async () => {
  const rig = makeRig();
  rig.store.noteTicket('ABC-1', 'coding');
  const reborn = makeRig({ port: rig.port, windowSession: 'w2' });
  reborn.store.noteTicket('ABC-1', 'delivered (PR opened)');
  assert.equal(triggerOf((await chatTurn(reborn, 'hello')).follow), 'ticket-delivered');
});

test('a /context turn after a long idle proposes nothing, and neither does a /compact turn or the turn after it', async () => {
  const a = makeRig();
  await chatTurn(a, 'morning');
  assert.equal((await chatTurn(a, '', { command: 'context', advanceMs: 3 * HOUR })).follow, undefined);
  const b = makeRig();
  b.ask.script['context-summary'] = modelSummary();
  await chatTurn(b, 'morning');
  await chatTurn(b, '', { command: 'compact', advanceMs: 3 * HOUR });
  assert.equal((await chatTurn(b, 'and now?')).follow, undefined, 'the idle boundary of the /compact turn was not kept for later');
});

test('a mode that is not dev or po is no mode, and the switch works in both directions', async () => {
  const a = makeRig();
  await chatTurn(a, 'one', { mode: 'dev' });
  assert.equal((await chatTurn(a, 'two', { mode: 'banana' as never })).follow, undefined);
  const b = makeRig();
  await chatTurn(b, 'one', { mode: 'po' });
  assert.equal(triggerOf((await chatTurn(b, 'two', { mode: 'dev' })).follow), 'mode-switch');
});

test('a /compact turn proposes nothing even with a delivered ticket waiting', async () => {
  const rig = makeRig();
  rig.ask.script['context-summary'] = modelSummary();
  await chatTurn(rig, 'hello');
  rig.store.noteTicket('ABC-1', 'delivered (PR opened)');
  assert.equal((await chatTurn(rig, '', { command: 'compact' })).follow, undefined);
});

test('a turn that was refused still remembers where the work is, and keeps a waiting boundary for the next answered turn', async () => {
  const rig = makeRig();
  await chatTurn(rig, 'look at acme/widget for ABC-5', { kind: 'refused' });
  assert.equal(rig.store.get().territory, 'acme/widget');
  assert.equal(rig.store.get().lastTicket, 'ABC-5');
  rig.store.noteTicket('ABC-1', 'delivered (PR opened)');
  await chatTurn(rig, 'another', { kind: 'refused' });
  assert.equal(triggerOf((await chatTurn(rig, 'ok now')).follow), 'ticket-delivered', 'the boundary waited');
});

test('a slash command turn remembers its territory and ticket without a topic verdict', async () => {
  const rig = makeRig();
  await chatTurn(rig, 'acme/widget ABC-9', { command: 'status' });
  assert.equal(rig.store.get().territory, 'acme/widget');
});

test('only the new fact is remembered: a ticket without a territory keeps the old territory, and the other way round', async () => {
  const rig = await started();
  await chatTurn(rig, 'in acme/widget please ABC-1');
  assert.deepEqual([rig.store.get().lastTicket, rig.store.get().territory], ['ABC-1', 'acme/widget']);
  await chatTurn(rig, 'still ABC-1');
  assert.equal(rig.store.get().territory, 'acme/widget');
  await chatTurn(rig, 'now in acme/widget again');
  assert.equal(rig.store.get().lastTicket, 'ABC-1');
  const t = makeRig();
  await chatTurn(t, 'acme/billing only');
  assert.equal(t.store.get().territory, 'acme/billing', 'a territory alone is remembered');
});

test('the tie-breaker is shown the earlier turns, not the one being judged', async () => {
  const rig = await started();
  rig.ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift":false}' });
  await chatTurn(rig, 'by the way, the weak question');
  const recent = rig.ask.calls.find((c) => c.prompt === 'topic-tiebreak')!.vars.RECENT_BLOCK!;
  assert.match(recent, /please work on ABC-1/);
  assert.doesNotMatch(recent, /weak question/);
});

test('the near-cap line is exactly the percent, and a cap that is not positive is no cap', async () => {
  const at = makeRig({ cap: 1000 });
  const r = await chatTurn(at, 'q', { answer: 'a'.repeat(3196) });
  assert.equal(at.store.get().contextTokens, 800);
  assert.equal(triggerOf(r.follow), 'near-cap', 'exactly 80% counts');
  const neg = makeRig({ cap: -5 });
  assert.equal((await chatTurn(neg, 'q', { answer: 'a'.repeat(400) })).follow, undefined);
  const zero = makeRig({ cap: 0 });
  assert.equal((await chatTurn(zero, 'q', { answer: 'a'.repeat(400) })).follow, undefined);
});

test('a proposal that was accepted is not proposed again on the next plain turn', async () => {
  const rig = await started();
  deliver(rig, 'ABC-2');
  assert.equal(triggerOf((await chatTurn(rig, 'it is delivered')).follow), 'ticket-delivered');
  await rig.compactor.accept('ticket-delivered');
  assert.equal((await chatTurn(rig, 'just following up')).follow, undefined);
});

test('a proposal that was declined does not come back in the next window session without a new reason', async () => {
  const rig = await started();
  deliver(rig, 'ABC-2');
  await chatTurn(rig, 'it is delivered');
  await rig.compactor.decline('ticket-delivered');
  rig.session.activate('w2');
  assert.equal((await chatTurn(rig, 'just following up')).follow, undefined);
});

test('an automatic compaction is not repeated on the next plain turn, and a delivered ticket it covered is not a boundary again', async () => {
  const d = makeRig();
  d.ask.script['context-summary'] = modelSummary();
  for (let i = 1; i <= 3; i++) {
    deliver(d, `ABC-${i}`);
    await chatTurn(d, `turn ${i}`);
    await d.compactor.accept('ticket-delivered');
  }
  deliver(d, 'ABC-9');
  const a2 = await chatTurn(d, 'turn 9');
  assert.match(a2.follow!.markdown, /Compacted automatically \(a ticket was delivered\)/);
  const m = d.store.get().compactions.length;
  assert.equal((await chatTurn(d, 'quiet')).follow, undefined);
  assert.equal(d.store.get().compactions.length, m, 'nothing was compacted again');
});

test('a ticket that is not delivered is never a delivered boundary', async () => {
  const rig = makeRig();
  rig.store.noteTicket('ABC-1', 'coding');
  assert.equal((await chatTurn(rig, 'hello')).follow, undefined);
});

test('declining another trigger does not mark delivered tickets as seen', async () => {
  const rig = makeRig();
  await chatTurn(rig, 'hello');
  rig.store.noteTicket('ABC-1', 'delivered (PR opened)');
  await rig.compactor.decline('near-cap');
  assert.equal(triggerOf((await chatTurn(rig, 'again')).follow), 'ticket-delivered');
});

test('accepting a proposal marks only the DELIVERED tickets as seen, not the ones still being worked on', async () => {
  const rig = await started();
  rig.store.noteTicket('ABC-7', 'coding');
  await rig.compactor.accept('near-cap');
  rig.store.noteTicket('ABC-7', 'delivered (PR opened)');
  assert.equal(triggerOf((await chatTurn(rig, 'and the other one?')).follow), 'ticket-delivered');
});

test('a waiting boundary survives a refused turn', async () => {
  const rig = await started();
  rig.flags.running = 1;
  deliver(rig, 'ABC-2');
  await chatTurn(rig, 'it is delivered');
  await chatTurn(rig, 'refused one', { kind: 'refused' });
  rig.flags.running = 0;
  assert.equal(triggerOf((await chatTurn(rig, 'quiet now')).follow), 'ticket-delivered');
});

test('the tie-breaker sees the most recent earlier turns', async () => {
  const rig = makeRig();
  rig.ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift":false}' });
  for (const t of ['alpha one', 'beta two', 'gamma three', 'delta four']) await chatTurn(rig, t);
  await chatTurn(rig, 'by the way, the weak question');
  const recent = rig.ask.calls.find((c) => c.prompt === 'topic-tiebreak')!.vars.RECENT_BLOCK!;
  assert.match(recent, /delta four/);
  assert.match(recent, /gamma three/);
});

test('a mode-switch proposal carries no scope reasons, whatever drifted before', async () => {
  const rig = await started();
  await chatTurn(rig, 'now ABC-2 please'); // the scope question
  deliver(rig, 'ABC-2');
  await chatTurn(rig, 'it is delivered');
  await rig.compactor.accept('ticket-delivered');
  await chatTurn(rig, 'one', { mode: 'dev' });
  const sw = await chatTurn(rig, 'two', { mode: 'po' });
  assert.equal(triggerOf(sw.follow), 'mode-switch');
  assert.doesNotMatch(sw.follow!.markdown, /ticket key changed/);
  assert.match(sw.follow!.markdown, /the mode switched\. The chat is at/);
});

test('a proposal says how often the person accepted this before', async () => {
  const rig = await started();
  deliver(rig, 'ABC-2');
  await chatTurn(rig, 'it is delivered');
  await rig.compactor.accept('ticket-delivered');
  deliver(rig, 'ABC-3');
  const second = await chatTurn(rig, 'and this one');
  assert.match(second.follow!.markdown, / You accepted this 1 of the last 1 times\./);
  await rig.compactor.decline('ticket-delivered');
  rig.session.activate('w2');
  deliver(rig, 'ABC-4');
  const third = await chatTurn(rig, 'and another');
  assert.match(third.follow!.markdown, / You accepted this 1 of the last 2 times\./);
  const fresh = await started();
  deliver(fresh, 'ABC-2');
  const first = await chatTurn(fresh, 'first time');
  assert.doesNotMatch(first.follow!.markdown, /You accepted this/);
});

test('undo takes back the compaction it names even when two share a moment', async () => {
  const rig = await started();
  await rig.compactor.compact('topic-shift', false);
  await rig.compactor.compact('near-cap', false, true);
  const recs = rig.store.get().compactions;
  assert.equal(recs[0]!.at, recs[1]!.at, 'the clock did not move between them');
  await rig.compactor.undo();
  assert.deepEqual(rig.store.get().compactions.map((c) => !!c.undone), [false, true]);
});

test('a compaction is traced with its trigger, and "asked" only for a manual one', async () => {
  const rig = await started();
  await rig.compactor.accept('ticket-delivered');
  assert.ok(rig.trace.some((l) => /compacted \(ticket-delivered\)/.test(l)));
  await rig.compactor.manual();
  assert.ok(rig.trace.some((l) => /compacted \(asked\)/.test(l)));
});

test('a refused compaction has no buttons', async () => {
  const empty = makeRig();
  assert.deepEqual((await empty.compactor.manual()).buttons, []);
  const busy = await started();
  busy.flags.running = 1;
  assert.deepEqual((await busy.compactor.manual()).buttons, []);
});

test('the summary prompt is given the state without finished handoffs, and the summary text is trimmed', async () => {
  const rig = await started();
  rig.store.update((s) => void s.handoffs.push({ id: 'h-1', role: 'reviewer', ticket: 'PR-9', status: 'done', startedAt: 1, updatedAt: 1, resumed: 0, report: 'FINISHED REPORT', milestones: [], transcript: '/t' }));
  rig.ask.script['context-summary'] = () => ({ ok: true, text: '  the summary  \n' });
  await rig.compactor.manual();
  const call = rig.ask.calls.find((c) => c.prompt === 'context-summary')!;
  assert.doesNotMatch(call.vars.STATE_BLOCK!, /FINISHED REPORT/);
  assert.equal(rig.store.get().summary!.text, 'the summary');
});

test('/context names the mode it speaks for, and lists exactly the five triggers', async () => {
  const rig = makeRig();
  const any = await rig.compactor.learned();
  assert.deepEqual(any.split('\n').map((l) => l.split(':')[0]), ['What compaction has learned (any mode)', '- ticket-delivered', '- mode-switch', '- topic-shift', '- near-cap', '- idle-return']);
  rig.store.setMode('po');
  assert.match(await rig.compactor.learned(), /^What compaction has learned \(PO mode\):/);
  rig.store.setMode('dev');
  assert.match(await rig.compactor.learned(), /^What compaction has learned \(Dev mode\):/);
});

test('"remembered" needs the newest three to be accepted: two, a decline among them, or an old decline are different', async () => {
  const rig = makeRig();
  const row = async () => (await rig.compactor.learned()).split('\n').find((l) => l.startsWith('- topic-shift'))!;
  const rec = (o: 'accepted' | 'declined') => rig.learn.record('topic-shift', undefined, o);
  await rec('accepted');
  await rec('accepted');
  assert.match(await row(), /asks first/, 'two accepts');
  await rec('declined');
  await rec('accepted');
  await rec('accepted');
  assert.match(await row(), /asks first/, 'accepted, accepted, declined, ...: not three in a row');
  await rec('accepted');
  assert.match(await row(), /remembered, compacts by itself/, 'three newest accepted, an older decline behind them');
  await rec('declined');
  await rec('accepted');
  assert.match(await row(), /asks first/, 'newest accepted, then a decline');
});

test('mechanicalSummary keeps a text that is exactly as long as the cap, and cuts a longer one at a line', () => {
  const turns = [{ role: 'user' as const, text: 'abc' }, { role: 'user' as const, text: 'def' }];
  const full = ['- Asked: abc', '- Asked: def'].join(String.fromCharCode(10));
  assert.equal(mechanicalSummary(undefined, turns, full.length), full);
  assert.equal(mechanicalSummary(undefined, turns, full.length - 1), '- Asked: def');
});

// ---- learnPort ----------------------------------------------------------------------------------------------------------

test('a failed initialisation is tried again by the next call', async () => {
  const sidecar = new FakeLearnSidecar();
  const p = sidecarLearnPort(sidecar, { storagePath: '/s', enabled: () => true, repo: () => undefined, now: () => 1, log: () => undefined });
  sidecar.failWith = new Error('down');
  await p.record('topic-shift', 'dev', 'accepted');
  sidecar.failWith = undefined;
  await p.record('topic-shift', 'dev', 'accepted');
  assert.equal(sidecar.requests.filter((r) => r.method === 'learn/init').length, 2, 'the failed one is asked again');
  assert.equal(sidecar.events.length, 1);
});

test('without a log function a failure is silent, and an answer with no list is an empty list', async () => {
  const sidecar = new FakeLearnSidecar();
  sidecar.failWith = new Error('down');
  const p = sidecarLearnPort(sidecar, { storagePath: '/s', enabled: () => true, repo: () => undefined, now: () => 1 });
  await p.record('topic-shift', 'dev', 'accepted');
  assert.equal(await p.tally('topic-shift', 'dev'), undefined);
  const bare = sidecarLearnPort({ request: async () => ({}) } as never, { storagePath: '/s', enabled: () => true, repo: () => undefined, now: () => 1 });
  assert.deepEqual(await bare.tally('topic-shift', 'dev'), { last: [], total: 0 });
});

// ---- D3 (2026-10-16): the reasons of a topic shift and the work-change hook ----------------------------------------------------

async function ticketShift(rig: Rig, key: string): Promise<{ markdown: string; trigger: string | undefined }> {
  const { follow } = await chatTurn(rig, `now ${key} please`);
  return { markdown: follow?.markdown ?? '', trigger: triggerOf(follow) };
}

test('a work change without a ticket keeps the ticket the next prompt is compared with', async () => {
  const rig = await started();
  assert.equal(rig.store.get().lastTicket, 'ABC-1');
  rig.compactor.noteWorkChange('the work moved');
  assert.equal(rig.store.get().lastTicket, 'ABC-1');
  rig.compactor.noteWorkChange('and again', 'ABC-9');
  assert.equal(rig.store.get().lastTicket, 'ABC-9');
});

test('a shift the light model confirmed names its reasons in the "New topic?" question', async () => {
  const rig = await started();
  await chatTurn(rig, 'look at acme/widget-api for me');
  rig.ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift": true}' });
  const { follow } = await chatTurn(rig, 'look at acme/billing-api for me please');
  assert.match(follow!.markdown, /^\*\*New topic\?\*\* [^.]*acme[^.]*\./);
  assert.equal(triggerOf(follow), undefined, 'a scope question, not a compaction proposal');
});

test('the reasons of one scope question are not carried into the next (after "Stay here" in a new session)', async () => {
  const rig = await started();
  const one = await ticketShift(rig, 'ABC-2');
  assert.match(one.markdown, /ticket key changed from ABC-1 to ABC-2/);
  await rig.compactor.decline('topic-shift');
  rig.session.activate('w2');
  const two = await ticketShift(rig, 'ABC-3');
  assert.match(two.markdown, /^\*\*New topic\?\*\* ticket key changed from ABC-2 to ABC-3\./);
  assert.doesNotMatch(two.markdown, /ABC-1 to ABC-2/);
});

test('the scope question is never learned or automatic: accepting compactions does not make a drift silent or automatic', async () => {
  const rig = await started();
  for (let i = 0; i < 3; i++) {
    deliver(rig, `ABC-${i + 10}`);
    await chatTurn(rig, 'it is delivered');
    await rig.compactor.accept('ticket-delivered');
  }
  const drift = await ticketShift(rig, 'ABC-2');
  assert.match(drift.markdown, /^\*\*New topic\?\*\*/);
  assert.doesNotMatch(drift.markdown, /Compacted automatically/);
  assert.equal(rig.store.get().compactions.filter((c) => c.auto).length, 0);
});

test('a work change records no reasons: the delivered proposal shows none, and nothing is asked afterwards either', async () => {
  const rig = await started();
  deliver(rig, 'ABC-1');
  rig.compactor.noteWorkChange('ad-hoc work was linked with ABC-7', 'ABC-7');
  const first = await chatTurn(rig, 'carry on');
  assert.equal(triggerOf(first.follow), 'ticket-delivered');
  assert.doesNotMatch(first.follow!.markdown, /ad-hoc work was linked/);
  const second = await chatTurn(rig, 'carry on again');
  assert.equal(second.follow, undefined);
});

test('a drift and a delivered ticket in one turn: the question is asked first, the compaction proposal comes on the next quiet turn', async () => {
  const rig = await started();
  deliver(rig, 'ABC-1');
  const first = await chatTurn(rig, 'now ABC-7 please');
  assert.match(first.follow!.markdown, /^\*\*New topic\?\*\*/);
  assert.equal(rig.store.get().compactions.length, 0);
  const second = await chatTurn(rig, 'carry on');
  assert.equal(triggerOf(second.follow), 'ticket-delivered');
});
