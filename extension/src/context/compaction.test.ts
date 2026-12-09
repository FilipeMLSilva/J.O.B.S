// Item 5: compaction that learns. "You propose, I confirm, you remember." The real Compactor, session, store and learn port
// over a fake sidecar that keeps the usage record the way Rust does. Binding rules under test: never compact mid-task; a declined
// proposal is not repeated for the same trigger in a session; automatic after 3 accepts in a row and ONE decline (or undo) resets
// the streak; undo; and a mechanical summary plus a report when the summary model cannot answer.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { NO_REPORTS, setResilienceSink, type ResilienceEvent } from '../resilience/report.js';
import { setTunableSource } from '../resilience/tunables.js';
import { mechanicalSummary } from './compaction.js';
import { chatTurn, makeRig, modelSummary, triggerOf, type Rig } from './testRig.js';

let reports: ResilienceEvent[] = [];
afterEach(() => {
  setResilienceSink(NO_REPORTS);
  setTunableSource(undefined);
});
function capture(): void {
  reports = [];
  setResilienceSink({ report: (e) => void reports.push(e) });
}

const HOUR = 60 * 60_000;

/** A rig with the summary model answering and the first ticket already talked about. */
async function started(over: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
  const rig = makeRig(over);
  rig.ask.script['context-summary'] = modelSummary('Rolling: the earlier talk, short.');
  await chatTurn(rig, 'please work on ABC-1');
  return rig;
}

/**
 * One compaction boundary per call: the next ticket is delivered. (a topic shift is no longer a compaction trigger, it is the
 * scope guard's "New topic?" question, so these cases use the delivered-ticket boundary, which is deterministic and per ticket.)
 */
let n = 1;
const shift = (rig: Rig) => {
  rig.store.noteTicket(`ABC-${++n}`, 'delivered (PR opened)');
  return chatTurn(rig, 'and what is next?');
};
/** The scope guard's own trigger: a different ticket key is a strong signal that the work left the item. */
const drift = (rig: Rig) => chatTurn(rig, `now ABC-${++n} please`);

// ---- proposals ----------------------------------------------------------------------------------------------------

test('a delivered ticket raises a proposal with the reason, a Compact now button and a Not now button', async () => {
  n = 1;
  const rig = await started();
  const { follow } = await shift(rig);
  assert.ok(follow, 'a proposal under the answer');
  assert.match(follow.markdown, /^\*\*Compaction proposal:\*\* a ticket was delivered\./);
  assert.match(follow.markdown, /Nothing is deleted from disk, and you can undo it\./);
  assert.deepEqual(follow.buttons.map((b) => [b.command, b.title]), [['jobs.context.compact', 'Compact now'], ['jobs.context.decline', 'Not now']]);
  assert.deepEqual(follow.buttons.map((b) => b.arguments), [[{ trigger: 'ticket-delivered' }], [{ trigger: 'ticket-delivered' }]]);
  assert.equal(rig.store.get().compactions.length, 0, 'proposing compacts nothing');
});

// ---- the scope guard replaces the topic-shift compaction -------------------------------------------------

test('U4 a strong topic signal (another ticket key) asks "New topic?" with its two buttons and NEVER proposes a compaction', async () => {
  n = 1;
  const rig = await started();
  const { follow } = await drift(rig);
  assert.ok(follow);
  assert.match(follow.markdown, /^\*\*New topic\?\*\* ticket key changed from ABC-1 to ABC-2\./);
  assert.doesNotMatch(follow.markdown, /Compaction proposal/);
  assert.deepEqual(follow.buttons.map((b) => [b.command, b.title]), [['jobs.chat.newTopic', 'Open a new chat'], ['jobs.context.decline', 'Stay here']]);
  assert.deepEqual(follow.buttons[0]!.arguments, [{ reasons: ['ticket key changed from ABC-1 to ABC-2'] }]);
  assert.deepEqual(follow.buttons[1]!.arguments, [{ trigger: 'topic-shift' }]);
  assert.equal(rig.store.get().compactions.length, 0);
  assert.equal(rig.ask.count('context-summary'), 0, 'no summary was asked for');
});

test('U4 "Stay here" is not asked again in the session; another window session asks again', async () => {
  n = 1;
  const rig = await started();
  assert.ok((await drift(rig)).follow);
  await rig.compactor.decline('topic-shift');
  assert.equal((await drift(rig)).follow, undefined);
  assert.equal((await drift(rig)).follow, undefined);
  rig.session.activate('w2');
  assert.match((await drift(rig)).follow?.markdown ?? '', /^\*\*New topic\?\*\*/);
});

test('U4 an unanswered "New topic?" is not repeated either', async () => {
  n = 1;
  const rig = await started();
  assert.ok((await drift(rig)).follow);
  assert.equal((await drift(rig)).follow, undefined);
});

test('U4 a long chat asks once: context.scope.extensiveTurns (40) turns, and not before', async () => {
  const rig = makeRig();
  for (let i = 1; i < 40; i++) assert.equal((await chatTurn(rig, `plain question ${i}`)).follow, undefined, `turn ${i}`);
  const at40 = await chatTurn(rig, 'plain question 40');
  assert.match(at40.follow?.markdown ?? '', /^\*\*New topic\?\*\* this chat has grown long\./);
  assert.equal((await chatTurn(rig, 'plain question 41')).follow, undefined, 'once');
});

test('U4 the scope question does not depend on the compaction preference: it is asked with proposals switched off', async () => {
  n = 1;
  const rig = await started();
  rig.flags.propose = false;
  const { follow } = await drift(rig);
  assert.match(follow?.markdown ?? '', /^\*\*New topic\?\*\*/);
  // ...and with proposals off a delivered ticket still proposes nothing.
  assert.equal((await shift(rig)).follow, undefined);
});

test('U4 noteWorkChange proposes nothing and moves lastTicket, with or without a ticket', async () => {
  const rig = await started();
  const before = rig.store.get().lastTicket;
  assert.equal(before, 'ABC-1');
  rig.compactor.noteWorkChange('role switched from Dev to Review on ABC-1');
  assert.equal(rig.store.get().lastTicket, 'ABC-1', 'no ticket: nothing moves');
  rig.compactor.noteWorkChange('ad-hoc work was linked with TESTING-123', 'TESTING-123');
  assert.equal(rig.store.get().lastTicket, 'TESTING-123');
  const { follow } = await chatTurn(rig, 'carry on please');
  assert.equal(follow, undefined, 'neither a question nor a proposal');
  assert.equal(rig.store.get().compactions.length, 0);
});

test('the same ticket again, or a plain follow-up, proposes nothing', async () => {
  const rig = await started();
  assert.equal((await chatTurn(rig, 'and what about ABC-1 tests?')).follow, undefined);
  assert.equal((await chatTurn(rig, 'thanks')).follow, undefined);
});

test('a mode switch proposes; the first turn of a mode does not', async () => {
  const rig = makeRig();
  assert.equal((await chatTurn(rig, 'status please', { mode: 'dev' })).follow, undefined);
  const { follow } = await chatTurn(rig, 'refine this story', { mode: 'po' });
  assert.equal(triggerOf(follow), 'mode-switch');
  assert.match(follow!.markdown, /the mode switched/);
});

test('a delivered ticket proposes once; a reload does not make it a new boundary; the next delivery does', async () => {
  const rig = makeRig();
  rig.store.noteTicket('ABC-1', 'delivered (PR opened)');
  const a = await chatTurn(rig, 'what is next?');
  assert.equal(triggerOf(a.follow), 'ticket-delivered');
  rig.ask.script['context-summary'] = modelSummary();
  await rig.compactor.accept('ticket-delivered');
  assert.equal((await chatTurn(rig, 'ok')).follow, undefined, 'the same delivered ticket is not proposed again');
  rig.store.noteTicket('ABC-2', 'delivered (PR opened)');
  assert.equal(triggerOf((await chatTurn(rig, 'and that one?')).follow), 'ticket-delivered');
  // A reload: tickets already delivered are not a new boundary.
  const reborn = makeRig({ port: rig.port, windowSession: 'w2' });
  assert.equal((await chatTurn(reborn, 'back again')).follow, undefined);
});

test('the chat nearing its token cap proposes; under the line it does not', async () => {
  const rig = makeRig({ cap: 1000 });
  assert.equal((await chatTurn(rig, 'q', { answer: 'a'.repeat(3000) })).follow, undefined, '750 of 1000 tokens is under 80%');
  const { follow } = await chatTurn(rig, 'more', { answer: 'b'.repeat(400) });
  assert.equal(triggerOf(follow), 'near-cap');
  assert.match(follow!.markdown, /the chat is nearing its size cap\. The chat is at \d+ of 1000 tokens/);
});

test('with no cap at all, the size never triggers anything', async () => {
  const rig = makeRig({ cap: undefined });
  assert.equal((await chatTurn(rig, 'q', { answer: 'a'.repeat(900_000) })).follow, undefined);
});

test('coming back after a long idle proposes AFTER the answer, with nothing forced first', async () => {
  const rig = makeRig();
  await chatTurn(rig, 'morning');
  const r = await chatTurn(rig, 'back from lunch', { advanceMs: 3 * HOUR });
  assert.ok(r.context.length > 0, 'the turn itself ran and was answered');
  assert.equal(triggerOf(r.follow), 'idle-return');
  assert.equal(rig.ask.calls.length, 0, 'no model call before the person is answered');
  // Not idle enough: nothing.
  const quiet = makeRig();
  await chatTurn(quiet, 'morning');
  assert.equal((await chatTurn(quiet, 'again', { advanceMs: 30 * 60_000 })).follow, undefined);
});

test('several boundaries in one turn make ONE proposal, for the first by priority', async () => {
  const rig = makeRig();
  await chatTurn(rig, 'start on ABC-1', { mode: 'dev' });
  rig.store.noteTicket('ABC-1', 'delivered (PR opened)');
  const { follow } = await chatTurn(rig, 'and now the other mode', { mode: 'po', advanceMs: 3 * HOUR });
  assert.equal(triggerOf(follow), 'ticket-delivered');
  // The rest wait for the next quiet turn rather than piling up on this one.
  assert.equal(follow!.buttons.length, 2);
});

test('weak signals only: the light model breaks the tie, once; a yes asks "New topic?", a no stays quiet', async () => {
  const rig = await started();
  rig.ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift": true}' });
  const { follow } = await chatTurn(rig, 'also, can you explain the release process?');
  assert.match(follow?.markdown ?? '', /^\*\*New topic\?\*\*/);
  assert.equal(rig.ask.count('topic-tiebreak'), 1);

  const no = await started();
  no.ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift": false}' });
  assert.equal((await chatTurn(no, 'also, can you explain the release process?')).follow, undefined);
  assert.equal(no.ask.count('topic-tiebreak'), 1);
});

test('the light model is NOT asked when the signals are strong, or when there are none', async () => {
  n = 1;
  const rig = await started();
  rig.ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift": true}' });
  await drift(rig); // strong
  await chatTurn(rig, 'just a plain follow-up question'); // none
  assert.equal(rig.ask.count('topic-tiebreak'), 0);
});

test('if the tie-breaker cannot answer, no shift is assumed and a report says why', async () => {
  capture();
  const rig = await started(); // no tie-break script: not ok
  const { follow } = await chatTurn(rig, 'by the way, who owns the pipeline?');
  assert.equal(follow, undefined);
  assert.ok(reports.some((r) => r.kind === 'prescreen_skipped' && r.stage === 'topic-tiebreak'));
});

test('slash commands and refused or failed turns never ask; the scope question is asked on an answered turn even with proposals switched off', async () => {
  n = 1;
  const rig = await started();
  assert.equal((await chatTurn(rig, 'ABC-9', { command: 'run' })).follow, undefined, 'a command is not a topic');
  assert.equal((await chatTurn(rig, 'now ABC-10 please', { kind: 'refused' })).follow, undefined);
  assert.equal((await chatTurn(rig, 'now ABC-11 please', { kind: 'failed' })).follow, undefined);
  rig.flags.propose = false;
  assert.match((await chatTurn(rig, 'now ABC-12 please')).follow?.markdown ?? '', /^\*\*New topic\?\*\*/);
  // Switching proposals on later does not fire an old, stale compaction boundary.
  rig.flags.propose = true;
  assert.equal((await chatTurn(rig, 'just following up')).follow, undefined);
});

// ---- never mid-task -------------------------------------------------------------------------------------------------

function running(rig: Rig): void {
  rig.store.update((s) => void s.handoffs.push({ id: 'h-1', role: 'dev-writer', ticket: 'ABC-1', status: 'running', startedAt: rig.clock.t, updatedAt: rig.clock.t, resumed: 0, report: '', milestones: [], transcript: '/t.md' }));
}

test('never mid-task: with a handoff in flight nothing is proposed, the trigger waits, and it is proposed on the next quiet turn', async () => {
  n = 1;
  const rig = await started();
  running(rig);
  const busy = await shift(rig);
  assert.equal(busy.follow, undefined);
  assert.ok(rig.trace.some((l) => /compaction \(ticket-delivered\) deferred: 1 handoff\(s\) in flight/.test(l)));
  assert.equal(rig.store.get().compactions.length, 0);
  rig.store.update((s) => void (s.handoffs[0]!.status = 'done'));
  const quiet = await chatTurn(rig, 'back to the details');
  assert.equal(triggerOf(quiet.follow), 'ticket-delivered', 'the deferred boundary is raised once the work is done');
});

test('never mid-task: a pipeline run going, or an approval waiting on the person, defers the proposal too', async () => {
  n = 1;
  const rig = await started();
  rig.flags.running = 1;
  assert.equal((await shift(rig)).follow, undefined);
  assert.ok(rig.trace.some((l) => /deferred: 1 pipeline run\(s\) going/.test(l)));
  rig.flags.running = 0;
  rig.flags.pending = [{ id: 'p1', kind: 'approval', text: 'ABC-2: apply the edits?', at: rig.clock.t }];
  assert.equal((await chatTurn(rig, 'still working on it')).follow, undefined);
  assert.ok(rig.trace.some((l) => /deferred: 1 decision\(s\) waiting on you/.test(l)));
  rig.flags.pending = [];
  assert.equal(triggerOf((await chatTurn(rig, 'done with the approval')).follow), 'ticket-delivered');
});

test('never mid-task, even when the person asks: compact() and /compact refuse while work is running, and change nothing', async () => {
  const rig = await started();
  running(rig);
  const before = JSON.stringify(rig.store.get().turnLog);
  for (const r of [await rig.compactor.manual(), await rig.compactor.compact('ticket-delivered', false), await rig.compactor.accept('ticket-delivered'), await rig.session.compactNow()]) {
    assert.equal('ok' in r ? r.ok : false, false);
    assert.match(r.markdown, /Not compacting now: 1 handoff\(s\) in flight\. Compacting never happens mid-task/);
  }
  assert.equal(JSON.stringify(rig.store.get().turnLog), before);
  assert.equal(rig.store.get().summary, undefined);
  assert.equal(rig.store.get().compactions.length, 0);
  assert.equal(rig.ask.count('context-summary'), 0, 'no summary was even asked for');
  assert.equal(rig.learnSidecar.events.length, 0, 'a refused accept is not a learned acceptance');
  rig.store.update((s) => void (s.handoffs[0]!.status = 'done'));
  rig.flags.running = 1;
  assert.equal((await rig.compactor.manual()).ok, false, 'a pipeline run counts as well');
});

test('a learned (automatic) compaction also waits for the work to finish', async () => {
  n = 1;
  const rig = await started();
  for (let i = 0; i < 3; i++) {
    const { follow } = await shift(rig);
    await rig.compactor.accept(triggerOf(follow) as 'ticket-delivered');
  }
  running(rig);
  const { follow } = await shift(rig);
  assert.equal(follow, undefined, 'stable pattern, but mid-task: nothing, not even the automatic one');
  assert.equal(rig.store.get().compactions.filter((c) => c.auto).length, 0);
});

// ---- declined proposals ----------------------------------------------------------------------------------------------

test('a declined proposal is not repeated for the same trigger in the session; another trigger is still proposed', async () => {
  n = 1;
  const rig = await started();
  const first = await shift(rig);
  assert.equal(triggerOf(first.follow), 'ticket-delivered');
  await rig.compactor.decline('ticket-delivered');
  assert.deepEqual(rig.store.get().declined, ['ticket-delivered']);
  assert.equal((await shift(rig)).follow, undefined);
  assert.equal((await shift(rig)).follow, undefined);
  assert.equal(rig.store.get().compactions.length, 0);
  // A different boundary is still proposed.
  assert.equal(triggerOf((await chatTurn(rig, 'something else entirely', { advanceMs: 3 * HOUR })).follow), 'idle-return');
});

test('an unanswered proposal is not repeated either', async () => {
  n = 1;
  const rig = await started();
  assert.equal(triggerOf((await shift(rig)).follow), 'ticket-delivered');
  assert.equal((await shift(rig)).follow, undefined);
});

test('a declined trigger is asked again in the next window session', async () => {
  n = 1;
  const rig = await started();
  await shift(rig);
  await rig.compactor.decline('ticket-delivered');
  assert.equal((await shift(rig)).follow, undefined);
  rig.session.activate('w2');
  assert.equal(triggerOf((await shift(rig)).follow), 'ticket-delivered');
});

test('declining a delivered ticket stops that delivery from being proposed again', async () => {
  const rig = makeRig();
  rig.store.noteTicket('ABC-1', 'delivered (PR opened)');
  assert.equal(triggerOf((await chatTurn(rig, 'hi')).follow), 'ticket-delivered');
  await rig.compactor.decline('ticket-delivered');
  rig.session.activate('w2'); // even a new session: the same delivery is not a new boundary
  assert.equal((await chatTurn(rig, 'hi again')).follow, undefined);
});

test('accepting and declining are written into the usage record: tool, mode, outcome and the correction', async () => {
  n = 1;
  const rig = await started();
  rig.store.setMode('dev');
  rig.ask.script['context-summary'] = modelSummary();
  await shift(rig);
  await rig.compactor.accept('ticket-delivered');
  await rig.compactor.decline('near-cap');
  assert.deepEqual(rig.learnSidecar.events, [
    { tool: 'jobs.compact_ticket_delivered', mode: 'dev', outcome: 'ok' },
    { tool: 'jobs.compact_near_cap', mode: 'dev', outcome: 'declined', correction: 'rejected_draft' },
  ]);
});

// ---- accepting, and learning: 3 accepts in a row make it automatic ---------------------------------------------------

test('accepting folds the earlier turns into the rolling summary, records the compaction and a decision, and offers Undo', async () => {
  n = 1;
  const rig = await started();
  await chatTurn(rig, 'second question');
  const { follow } = await shift(rig);
  const r = await rig.compactor.accept(triggerOf(follow) as 'ticket-delivered');
  assert.equal(r.ok, true);
  assert.match(r.markdown, /^Compacted 6 turn\(s\) into a \d+-character rolling summary\./);
  assert.deepEqual(r.buttons.map((b) => b.title), ['Undo']);
  const s = rig.store.get();
  assert.equal(s.summary?.text, 'Rolling: the earlier talk, short.');
  assert.equal(s.summary?.turns, 6);
  assert.equal(s.turnLog.length, 0);
  assert.equal(s.floor, rig.session.seenTurns().len);
  assert.equal(s.injectPending, true);
  assert.deepEqual(s.compactions.map((c) => [c.trigger, c.auto, c.by]), [['ticket-delivered', false, 'model']]);
  assert.deepEqual(s.decisions.at(-1), { at: s.decisions.at(-1)!.at, text: 'Compacted the chat (a ticket was delivered)', reason: 'accepted the proposal' });
  assert.equal(s.contextTokens, Math.ceil('Rolling: the earlier talk, short.'.length / 4));
  // The summary model got the previous summary, the state and the transcript.
  const call = rig.ask.calls.find((c) => c.prompt === 'context-summary')!;
  assert.equal(call.vars.SUMMARY_CAP, '2400');
  assert.equal(call.vars.PREVIOUS_SUMMARY_BLOCK, '(none)');
  assert.match(call.vars.TRANSCRIPT_BLOCK!, /^user: please work on ABC-1\nassistant: Answer to: please work on ABC-1/);
  assert.match(call.vars.STATE_BLOCK!, /Open tickets and their pipeline state/);
  assert.equal(call.maxValueChars, 24_000);
});

test('after 3 accepts in a row the same trigger is compacted automatically, with a note and an Undo', async () => {
  n = 1;
  const rig = await started();
  for (let i = 1; i <= 3; i++) {
    const { follow } = await shift(rig);
    assert.equal(triggerOf(follow), 'ticket-delivered', `accept ${i} was still asked`);
    await rig.compactor.accept('ticket-delivered');
  }
  const { follow } = await shift(rig);
  assert.ok(follow);
  assert.match(follow.markdown, /^_Compacted automatically \(a ticket was delivered\): you have accepted this 3 times in a row\. Compacted \d+ turn\(s\)/);
  assert.deepEqual(follow.buttons.map((b) => b.title), ['Undo'], 'no question this time, only the way back');
  assert.equal(follow.buttons.some((b) => b.command === 'jobs.context.decline'), false);
  const last = rig.store.get().compactions.at(-1)!;
  assert.deepEqual([last.trigger, last.auto], ['ticket-delivered', true]);
  // And it keeps going automatically.
  const again = await shift(rig);
  assert.match(again.follow!.markdown, /Compacted automatically/);
});

test('two accepts are not enough; the number is a tunable', async () => {
  n = 1;
  const rig = await started();
  for (let i = 0; i < 2; i++) {
    await shift(rig);
    await rig.compactor.accept('ticket-delivered');
  }
  assert.equal(triggerOf((await shift(rig)).follow), 'ticket-delivered', 'still asks after 2');
  setTunableSource((k) => (k === 'context.compact.autoAfterAccepts' ? 2 : undefined));
  const rig2 = await started();
  for (let i = 0; i < 2; i++) {
    await shift(rig2);
    await rig2.compactor.accept('ticket-delivered');
  }
  assert.match((await shift(rig2)).follow!.markdown, /accepted this 2 times in a row/);
});

test('ONE decline resets the streak: it takes 3 fresh accepts again', async () => {
  n = 1;
  const rig = await started();
  for (let i = 0; i < 2; i++) {
    await shift(rig);
    await rig.compactor.accept('ticket-delivered');
  }
  await shift(rig);
  await rig.compactor.decline('ticket-delivered'); // accepted, accepted, DECLINED
  rig.session.activate('w2'); // a declined trigger rests for the session; the record keeps the decline
  for (let i = 1; i <= 2; i++) {
    const { follow } = await shift(rig);
    assert.equal(triggerOf(follow), 'ticket-delivered', `accept ${i} after the decline is asked`);
    await rig.compactor.accept('ticket-delivered');
  }
  const third = await shift(rig);
  assert.equal(triggerOf(third.follow), 'ticket-delivered', 'two accepts since the decline is not a streak of 3');
  await rig.compactor.accept('ticket-delivered');
  assert.match((await shift(rig)).follow!.markdown, /Compacted automatically/);
});

test('the streak is per trigger and per mode', async () => {
  n = 1;
  const rig = await started();
  rig.store.setMode('dev');
  for (let i = 0; i < 3; i++) {
    await shift(rig);
    await rig.compactor.accept('ticket-delivered');
  }
  // A different trigger has no record of its own.
  await chatTurn(rig, 'ping'); // a compaction empties the log, and an idle return needs something to resume
  assert.equal(triggerOf((await chatTurn(rig, 'hello', { advanceMs: 3 * HOUR })).follow), 'idle-return');
  // The same trigger in the other mode is learned separately.
  rig.store.setMode('po');
  assert.equal(triggerOf((await shift(rig)).follow), 'ticket-delivered');
});

test('undoing an automatic compaction is recorded and ends the streak: it asks again', async () => {
  n = 1;
  const rig = await started();
  for (let i = 0; i < 3; i++) {
    await shift(rig);
    await rig.compactor.accept('ticket-delivered');
  }
  const auto = await shift(rig);
  assert.match(auto.follow!.markdown, /Compacted automatically/);
  const u = await rig.compactor.undo();
  assert.equal(u.ok, true);
  assert.deepEqual(rig.learnSidecar.events.at(-1), { tool: 'jobs.compact_ticket_delivered', mode: 'any', outcome: 'ok', correction: 'undo' });
  assert.equal(triggerOf((await shift(rig)).follow), 'ticket-delivered', 'back to asking');
});

test('autoCompact switched off: a stable pattern still only asks', async () => {
  n = 1;
  const rig = await started();
  for (let i = 0; i < 3; i++) {
    await shift(rig);
    await rig.compactor.accept('ticket-delivered');
  }
  rig.flags.auto = false;
  assert.equal(triggerOf((await shift(rig)).follow), 'ticket-delivered');
});

test('learning paused or off: nothing is recorded and nothing is ever automatic', async () => {
  n = 1;
  const rig = await started();
  rig.flags.learning = false;
  for (let i = 0; i < 5; i++) {
    const { follow } = await shift(rig);
    assert.equal(triggerOf(follow), 'ticket-delivered');
    await rig.compactor.accept('ticket-delivered');
  }
  assert.equal(rig.learnSidecar.events.length, 0);
  assert.equal(rig.learnSidecar.requests.length, 0);
});

test('a usage record that cannot be read asks instead of guessing', async () => {
  n = 1;
  const rig = await started();
  rig.learnSidecar.failWith = new Error('learn store busy');
  const { follow } = await shift(rig);
  assert.equal(triggerOf(follow), 'ticket-delivered');
  assert.doesNotMatch(follow!.markdown, /You accepted this/);
});

test('/context says what has been learned per trigger', async () => {
  n = 1;
  const rig = await started();
  for (let i = 0; i < 3; i++) {
    await shift(rig);
    await rig.compactor.accept('ticket-delivered');
  }
  await rig.compactor.decline('near-cap');
  const text = await rig.compactor.learned();
  assert.match(text, /^What compaction has learned \(any mode\):/);
  assert.match(text, /- ticket-delivered: 3 accepted of the last 3; remembered, compacts by itself \(Undo stays\)\./);
  assert.match(text, /- near-cap: 0 accepted of the last 1; asks first \(3 accepts in a row make it automatic\)\. Declined in this session: not asked again\./);
  assert.match(text, /- mode-switch: no decision yet \(asks first\)\./);
});

// ---- undo ---------------------------------------------------------------------------------------------------------------

test('undo brings back the summary, the replay floor, and the folded turns ahead of those logged since, and re-injects', async () => {
  const rig = await started();
  await chatTurn(rig, 'second question');
  const before = rig.store.get();
  const turnsBefore = before.turnLog.map((t) => t.text);
  await rig.compactor.manual();
  assert.equal(rig.store.get().turnLog.length, 0);
  await chatTurn(rig, 'asked after the compaction');
  rig.store.update((s) => void (s.injectPending = false));
  const u = await rig.compactor.undo();
  assert.equal(u.ok, true);
  assert.match(u.markdown, /^Undone: the earlier conversation is replayed again\./);
  const s = rig.store.get();
  assert.equal(s.summary, undefined);
  assert.equal(s.floor, 0);
  assert.equal(s.anchor, '');
  assert.deepEqual(s.turnLog.map((t) => t.text), [...turnsBefore, 'asked after the compaction', 'Answer to: asked after the compaction']);
  assert.equal(s.injectPending, true);
  assert.equal(s.compactions[0]!.undone, true);
  assert.equal(rig.session.floorFor(rig.history), 0, 'every turn is replayed again');
});

test('undo restores the PREVIOUS summary when there was one, and takes the compactions back one at a time', async () => {
  const rig = await started();
  rig.ask.script['context-summary'] = modelSummary('first summary');
  await rig.compactor.manual();
  await chatTurn(rig, 'more talk');
  rig.ask.script['context-summary'] = modelSummary('second summary');
  await rig.compactor.manual();
  assert.equal(rig.store.get().summary?.text, 'second summary');
  assert.equal(rig.ask.calls.at(-1)!.vars.PREVIOUS_SUMMARY_BLOCK, 'first summary');
  assert.match((await rig.compactor.undo()).markdown, /behind the previous summary/);
  assert.equal(rig.store.get().summary?.text, 'first summary');
  await rig.compactor.undo();
  assert.equal(rig.store.get().summary, undefined);
  const none = await rig.compactor.undo();
  assert.deepEqual([none.ok, none.markdown], [false, 'There is no compaction to undo.']);
});

test('undoing a compaction you asked for is not a learned signal', async () => {
  const rig = await started();
  await rig.compactor.manual();
  await rig.compactor.undo();
  assert.equal(rig.learnSidecar.events.length, 0);
});

test('only the last 5 compactions are kept for undo', async () => {
  const rig = await started();
  for (let i = 0; i < 7; i++) {
    await chatTurn(rig, `turn ${i}`);
    await rig.compactor.manual();
  }
  assert.equal(rig.store.get().compactions.length, 5);
});

// ---- the summary, its fallback and its report -----------------------------------------------------------------------

test('a manual compaction (/compact) is not a learned decision and needs something to compact', async () => {
  const empty = makeRig();
  const none = await empty.compactor.manual();
  assert.deepEqual([none.ok, none.markdown], [false, 'There is nothing to compact yet.']);
  const rig = await started();
  const r = await rig.compactor.manual();
  assert.equal(r.ok, true);
  assert.equal(rig.learnSidecar.events.length, 0);
  assert.equal(rig.store.get().decisions.length, 0);
  assert.ok(rig.trace.some((l) => /compacted \(asked\)/.test(l)));
});

test('the summary is cut to context.summaryMaxChars', async () => {
  setTunableSource((k) => (k === 'context.summaryMaxChars' ? 500 : undefined));
  const rig = await started();
  rig.ask.script['context-summary'] = modelSummary('S'.repeat(5000));
  await rig.compactor.manual();
  assert.equal(rig.store.get().summary!.text.length, 500);
  assert.equal(rig.ask.calls.find((c) => c.prompt === 'context-summary')!.vars.SUMMARY_CAP, '500');
});

test('when the summary model cannot answer, a mechanical summary stands, the person is told, and a report is written', async () => {
  capture();
  const rig = await started();
  delete rig.ask.script['context-summary']; // not ok: "no model"
  await chatTurn(rig, 'a second thing to ask');
  const r = await rig.compactor.manual();
  assert.equal(r.ok, true, 'the compaction still happens');
  assert.match(r.markdown, /the summary model could not answer, so a plain mechanical summary stands; a report was written/);
  const s = rig.store.get();
  assert.equal(s.compactions[0]!.by, 'mechanical');
  assert.equal(s.summary!.text, '- Asked: please work on ABC-1\n- Asked: a second thing to ask');
  const rep = reports.filter((x) => x.kind === 'summary_template');
  assert.equal(rep.length, 1);
  assert.deepEqual([rep[0]!.outcome, rep[0]!.via, rep[0]!.stage], ['fell-back', 'template', 'context-summary']);
  assert.match(rep[0]!.sample!, /unavailable: no model/);
});

test('a summary model that throws, or returns blank text, falls back the same way, each with its own report', async () => {
  capture();
  const rig = await started();
  rig.ask.script['context-summary'] = () => { throw new Error('model exploded'); };
  await rig.compactor.manual();
  assert.equal(rig.store.get().compactions[0]!.by, 'mechanical');
  await chatTurn(rig, 'again');
  rig.ask.script['context-summary'] = () => ({ ok: true, text: '   ' });
  await rig.compactor.manual();
  assert.equal(rig.store.get().compactions[1]!.by, 'mechanical');
  assert.deepEqual(reports.map((r) => r.sample), ['model exploded', 'the summary came back empty']);
});

test('mechanicalSummary keeps the previous summary, one line per earlier person turn, and stays inside the cap', () => {
  const turns = [{ role: 'user' as const, text: 'first question' }, { role: 'assistant' as const, text: 'an answer that is not repeated' }, { role: 'user' as const, text: 'q'.repeat(300) }];
  const text = mechanicalSummary('Earlier summary.', turns, 5000);
  assert.deepEqual(text.split('\n'), ['Earlier summary.', '- Asked: first question', `- Asked: ${'q'.repeat(140)}`]);
  const cut = mechanicalSummary(undefined, Array.from({ length: 50 }, (_, i) => ({ role: 'user' as const, text: `question number ${i}` })), 200);
  assert.ok(cut.length <= 200);
  assert.ok(cut.includes('question number 49'), 'the newest are kept');
  assert.ok(!cut.includes('question number 0\n'), 'the oldest go first');
  assert.ok(cut.startsWith('- Asked'), 'never starts mid-line');
});

// ---- state survives a compaction ------------------------------------------------------------------------------------

test('state survives a compaction: a decision, a pending approval and a finished handoff are all in front of the master afterwards', async () => {
  const rig = await started();
  rig.store.addDecision('Ship the small fix', 'less risk than the refactor');
  rig.flags.pending = [{ id: 'p1', kind: 'approval', text: 'ABC-1: apply the edits to src/date.ts?', at: rig.clock.t }];
  rig.store.update((s) => void s.handoffs.push({ id: 'h-9', role: 'reviewer', ticket: 'PR-9', status: 'done', startedAt: 1, updatedAt: 1, resumed: 0, report: 'DONE: review drafted', milestones: [], transcript: '/t/h-9.md' }));
  await chatTurn(rig, 'one more thing');
  const r = await rig.compactor.manual();
  assert.equal(r.ok, true);
  assert.equal(rig.store.get().turnLog.length, 0, 'the talk is folded away...');
  const plan = await chatTurn(rig, 'where are we?');
  assert.ok(plan.context.startsWith('Rolling summary of the earlier conversation:\nRolling: the earlier talk, short.'));
  assert.match(plan.context, /Ship the small fix\. Reason: less risk than the refactor/);
  assert.match(plan.context, /approval: ABC-1: apply the edits to src\/date\.ts\?/);
  assert.match(plan.context, /reviewer on PR-9 \[done\]: DONE: review drafted \(transcript: \/t\/h-9\.md\)/);
  assert.match(plan.context, /ABC-1: /);
});

test('the replay floor after a compaction skips exactly the folded turns', async () => {
  const rig = await started();
  await chatTurn(rig, 'second');
  await rig.compactor.manual();
  const folded = rig.history.length;
  await chatTurn(rig, 'third');
  const plan = await rig.session.begin({ prompt: 'fourth', history: rig.history });
  assert.equal(plan.skip, folded);
  // A different chat (another history) is not trimmed by this floor.
  const other = await rig.session.begin({ prompt: 'x', history: [{ role: 'user', text: 'u' }, { role: 'assistant', text: 'a' }, { role: 'user', text: 'u2' }, { role: 'assistant', text: 'a2' }, { role: 'user', text: 'u3' }, { role: 'assistant', text: 'a3' }] });
  assert.equal(other.skip, 0);
});

// ---- D3 (2026-10-16): a topic shift is a change of WORK --------------------------------------------------------------------

test('a repo change alone is weak: only the light model can turn it into a "New topic?" question', async () => {
  const rig = await started();
  await chatTurn(rig, 'look at acme/widget-api for me');
  rig.ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift": false}' });
  const no = await chatTurn(rig, 'now look at acme/billing-api for me please');
  assert.equal(rig.ask.count('topic-tiebreak'), 1, 'asked, because the repo change is only a weak signal');
  assert.equal(no.follow, undefined, 'and the light model said no');
  const rig2 = await started();
  await chatTurn(rig2, 'look at acme/widget-api for me');
  rig2.ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift": true}' });
  assert.match((await chatTurn(rig2, 'look at acme/billing-api for me please')).follow?.markdown ?? '', /^\*\*New topic\?\*\*/);
});

test('ad-hoc work linked with a ticket moves lastTicket and proposes nothing (the item has its own chat)', async () => {
  const rig = await started();
  rig.ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift": true}' });
  rig.session.noteAdhocLinked('TESTING-123');
  const { follow } = await chatTurn(rig, 'carry on please');
  assert.equal(follow, undefined);
  assert.equal(rig.ask.count('topic-tiebreak'), 0);
  assert.equal(rig.store.get().lastTicket, 'TESTING-123', 'the linked ticket is the one the next prompt is compared with');
});

test('a handoff to another role on the same ticket proposes nothing now', async () => {
  const rig = await started();
  const invoke = async (): Promise<string> => 'DONE: ok';
  await rig.session.handoff('reviewer ABC-1 review it', invoke);
  rig.store.update((s) => { for (const h of s.handoffs) h.status = 'done'; });
  assert.equal((await chatTurn(rig, 'thanks')).follow, undefined);
  assert.equal(rig.store.get().compactions.length, 0);
});

test('a handoff on another ticket moves lastTicket to it, so the next plain turn is not a drift', async () => {
  const rig = await started();
  rig.session.deps.store.update((s) => void (s.lastTicket = 'ABC-1'));
  await rig.session.handoff('po-refiner TESTING-5 refine it', async () => 'DONE: ok');
  rig.store.update((s) => { for (const h of s.handoffs) h.status = 'done'; });
  assert.equal(rig.store.get().lastTicket, 'TESTING-5');
  assert.equal((await chatTurn(rig, 'thanks')).follow, undefined);
});

test('a work change noted mid-task is not a boundary at all: no question, no proposal, ever', async () => {
  const rig = await started();
  rig.flags.running = 1;
  rig.session.noteAdhocLinked('ABC-77');
  assert.equal((await chatTurn(rig, 'carry on please')).follow, undefined);
  rig.flags.running = 0;
  assert.equal((await chatTurn(rig, 'carry on again')).follow, undefined);
  assert.equal(rig.store.get().lastTicket, 'ABC-77');
});
