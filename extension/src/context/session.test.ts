// Items 3, 6, 7 and 9: the master @jobs session. The survival template (its 8 fields), re-injection after a reload and after a
// compaction, the replay floor, the token measure (each text counted once, cached; the real count else chars/4) against the cap,
// the readout, `/context`. Real session and store over fakes.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { NO_REPORTS, setResilienceSink } from '../resilience/report.js';
import { setTunableSource } from '../resilience/tunables.js';
import { describeCredits, hashText, usableTurns } from './session.js';
import { DEFAULT_CONTEXT_TEMPLATE, TEMPLATE_FIELDS, injectionBlock, renderTemplate, stateHeader, templateUsable, templateValues, autonomyLine } from './template.js';
import { chatTurn, makeRig, MemoryStatePort, modelSummary, START, type Rig } from './testRig.js';
import { contextText, creditsText, handoffsText, readoutTone, type ContextReadout } from './indicator.js';

afterEach(() => {
  setResilienceSink(NO_REPORTS);
  setTunableSource(undefined);
});

const root = join(__dirname, '..', '..', '..');

// ---- the template: 8 fields -----------------------------------------------------------------------------------------

test('the survival template has exactly the 8 fields of the spec, in order', () => {
  assert.deepEqual([...TEMPLATE_FIELDS], ['TICKETS', 'PENDING', 'HANDOFFS', 'MODE', 'BUDGET', 'PREFERENCES', 'DECISIONS', 'LINKS']);
  const found = [...DEFAULT_CONTEXT_TEMPLATE.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((m) => m[1]);
  assert.deepEqual(found, [...TEMPLATE_FIELDS]);
});

test('the exposed prompt file names exactly the same 8 fields as the built-in copy', () => {
  const file = readFileSync(join(root, 'jobs-expose', 'prompts', 'context-template.txt'), 'utf8');
  assert.deepEqual([...file.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((m) => m[1]), [...TEMPLATE_FIELDS]);
  assert.ok(templateUsable(file));
});

test('a template is usable only when it keeps every field', () => {
  assert.ok(templateUsable(DEFAULT_CONTEXT_TEMPLATE));
  for (const f of TEMPLATE_FIELDS) assert.ok(!templateUsable(DEFAULT_CONTEXT_TEMPLATE.replace(`{{${f}}}`, '')), `missing ${f}`);
  assert.ok(!templateUsable(undefined));
  assert.ok(!templateUsable(''));
});

test('each field is filled from the state: tickets, pending, handoffs, mode, budget, preferences, last 3 decisions, links', async () => {
  const rig = makeRig();
  const { store } = rig;
  store.noteTicket('ABC-1', 'coding');
  store.setPending([{ id: 'p1', kind: 'approval', text: 'ABC-1: apply the edits?', at: START }]);
  store.update((s) => {
    s.handoffs.push({ id: 'h-1', role: 'dev-writer', ticket: 'ABC-1', status: 'running', startedAt: START, updatedAt: START, resumed: 1, report: '', milestone: 'edits proposed', milestones: [], transcript: '/t.md' });
    s.handoffs.push({ id: 'h-2', role: 'reviewer', ticket: 'PR-9', status: 'done', startedAt: START, updatedAt: START, resumed: 0, report: 'reviewed', milestones: [], transcript: '/t2.md' });
  });
  store.setMode('po');
  store.addPreference('answers under five lines');
  for (let i = 1; i <= 5; i++) store.addDecision(`decision ${i}`, `reason ${i}`);
  store.addLink('trace', '/t/trace.json');
  const v = templateValues(store.get(), { budget: 'Credits: 12 used today.' }, START + 30 * 60_000);
  assert.match(v.TICKETS, /^- ABC-1: coding \(30 min ago\)$/);
  assert.match(v.PENDING, /^- approval: ABC-1: apply the edits\?$/);
  assert.match(v.HANDOFFS, /dev-writer on ABC-1 \(edits proposed\), started 30 min ago, resumed 1x/);
  assert.ok(!v.HANDOFFS.includes('PR-9'), 'only handoffs in flight');
  assert.equal(v.MODE, 'PO mode. Autonomous: off (J.O.B.S asks first).');
  assert.equal(v.BUDGET, 'Credits: 12 used today.');
  assert.equal(v.PREFERENCES, '- answers under five lines');
  assert.deepEqual(v.DECISIONS.split('\n'), ['- decision 3. Reason: reason 3', '- decision 4. Reason: reason 4', '- decision 5. Reason: reason 5'], 'the last 3, with their reasons');
  assert.equal(v.LINKS, '- trace: /t/trace.json');
});

test('an empty state says so in every field instead of leaving a blank', () => {
  const rig = makeRig();
  const v = templateValues(rig.store.get(), { budget: 'b' }, START);
  assert.equal(v.TICKETS, '- none open');
  assert.equal(v.PENDING, '- nothing waiting');
  assert.equal(v.HANDOFFS, '- none in flight');
  assert.match(v.MODE, /^unknown mode/);
  assert.equal(v.PREFERENCES, '- none stated');
  assert.equal(v.DECISIONS, '- none yet');
  assert.equal(v.LINKS, '- none yet');
});

test('autonomous mode is stated plainly in the MODE field', () => {
  const rig = makeRig();
  const v = templateValues(rig.store.get(), { budget: '', autonomous: true, mode: 'dev' }, START);
  assert.equal(v.MODE, 'Dev mode. Autonomous: ON (J.O.B.S acts without asking, every guard holds).');
});

test('renderTemplate fills each placeholder once and never rescans substituted text', () => {
  const out = renderTemplate('A {{TICKETS}} B {{MODE}} C {{UNKNOWN}}', { TICKETS: 'has {{MODE}} inside', MODE: 'dev' });
  assert.equal(out, 'A has {{MODE}} inside B dev C {{UNKNOWN}}');
});

test('injectionBlock puts the rolling summary first, then the filled template, then the short handoff entries', () => {
  const rig = makeRig();
  rig.store.update((s) => {
    s.summary = { text: 'We fixed the date bug.', at: START, turns: 6 };
    s.handoffs.push({ id: 'h-2', role: 'reviewer', ticket: 'PR-9', status: 'done', startedAt: START, updatedAt: START, resumed: 0, report: 'DONE: reviewed', milestones: [], transcript: '/t2.md' });
  });
  const block = injectionBlock(rig.store.get(), { budget: 'B' }, DEFAULT_CONTEXT_TEMPLATE, START);
  const iSummary = block.indexOf('Rolling summary of the earlier conversation:\nWe fixed the date bug.');
  const iTemplate = block.indexOf('J.O.B.S master state.');
  const iEntries = block.indexOf('Handoff entries (short; the full transcripts are on disk):');
  assert.ok(iSummary === 0 && iTemplate > iSummary && iEntries > iTemplate, `${iSummary} ${iTemplate} ${iEntries}`);
  assert.match(block, /- reviewer on PR-9 \[done\]: DONE: reviewed \(transcript: \/t2\.md\)/);
});

test('the one-line state header carries mode, autonomy, open tickets, handoffs and pending counts', () => {
  const rig = makeRig();
  rig.store.setMode('dev');
  rig.store.noteTicket('ABC-1', 'coding');
  rig.store.setAutonomous(true);
  assert.equal(stateHeader(rig.store.get(), { budget: '' }), 'Master: Dev mode, autonomous ON; tickets: ABC-1 coding; 0 handoff(s) in flight; 0 pending.');
  assert.match(stateHeader(makeRig().store.get(), { budget: '' }), /^Master: unknown mode; no open tickets; 0 handoff\(s\) in flight; 0 pending\.$/);
});

// ---- re-injection ----------------------------------------------------------------------------------------------------

async function seeded(): Promise<Rig> {
  const rig = makeRig();
  rig.store.noteTicket('ABC-1', 'coding');
  rig.store.addDecision('Use the small fix', 'less risk');
  rig.store.addPreference('answers under five lines');
  await chatTurn(rig, 'hello there'); // the first turn consumes the first injection
  return rig;
}

test('the first turn of a session carries the whole state once; the next turns only the one-line header', async () => {
  const rig = makeRig();
  rig.store.noteTicket('ABC-1', 'coding');
  const first = await chatTurn(rig, 'what is open?');
  for (const needle of ['Open tickets and their pipeline state:', 'Pending decisions and approvals:', 'Handoffs in flight:', 'Mode and autonomous state:', 'Budget used and remaining:', "The user's stated preferences:", 'The last 3 decisions, with their reasons:', 'Links to traces and reports:', 'ABC-1: coding']) {
    assert.ok(first.context.includes(needle), `first turn lacks "${needle}"`);
  }
  assert.equal(rig.store.get().injectPending, false);
  assert.ok(rig.trace.some((l) => /master state re-injected/.test(l)));
  const second = await chatTurn(rig, 'and now?');
  assert.ok(!second.context.includes('Open tickets and their pipeline state:'), 'not repeated on every turn');
  assert.match(second.context, /^Master: unknown mode; tickets: ABC-1 coding; 0 handoff\(s\) in flight; 0 pending\.$/);
});

test('after a window reload the saved state is put back in front of the master before the next turn', async () => {
  const rig = await seeded();
  assert.equal(rig.store.get().injectPending, false);
  // The window reloads: a new store and session over the same file.
  const reborn = makeRig({ port: rig.port, windowSession: 'w2' });
  assert.equal(reborn.store.get().injectPending, true);
  const plan = await chatTurn(reborn, 'where were we?');
  assert.match(plan.context, /ABC-1: coding/);
  assert.match(plan.context, /Use the small fix\. Reason: less risk/);
  assert.match(plan.context, /- answers under five lines/);
  assert.equal(reborn.store.get().injectPending, false, 'once, not on every turn');
  assert.ok(reborn.trace.some((l) => /master session resumed from disk/.test(l)));
});

test('a cold resume after a long idle resumes: the state is injected, nothing is asked first, and the trace says so', async () => {
  const rig = await seeded();
  const reborn = makeRig({ port: rig.port, windowSession: 'w2' });
  reborn.clock.t = START + 5 * 60 * 60_000; // 5 h later; the default idle limit is 120 min
  const plan = await reborn.session.begin({ prompt: 'back', history: [] });
  assert.match(plan.context, /ABC-1: coding/);
  assert.ok(reborn.trace.some((l) => /cold resume after a long idle/.test(l)));
  assert.equal(reborn.ask.calls.length, 0, 'no model call, no question, before the answer');
});

test('after a compaction the next turn re-injects the summary first, then the full state', async () => {
  const rig = await seeded();
  rig.ask.script['context-summary'] = modelSummary('We said hello.');
  await chatTurn(rig, 'one more');
  assert.equal(rig.store.get().injectPending, false);
  const r = await rig.compactor.manual();
  assert.ok(r.ok);
  assert.equal(rig.store.get().injectPending, true);
  const plan = await chatTurn(rig, 'after the compaction');
  assert.ok(plan.context.startsWith('Rolling summary of the earlier conversation:\nWe said hello.'));
  assert.match(plan.context, /Open tickets and their pipeline state:\n- ABC-1: coding/);
  assert.match(plan.context, /Use the small fix\. Reason: less risk/);
  assert.equal(rig.store.get().injectPending, false);
  const next = await chatTurn(rig, 'and then');
  assert.ok(next.context.startsWith('Rolling summary of the earlier conversation:\nWe said hello.\n\nMaster:'), 'the summary rides in front of every later turn');
});

test('an exposed template is used when it keeps every field; a broken one falls back to the built-in', async () => {
  const rig = makeRig();
  rig.flags.template = DEFAULT_CONTEXT_TEMPLATE.replace('J.O.B.S master state.', 'CUSTOM STATE HEADER.');
  const a = await chatTurn(rig, 'one');
  assert.match(a.context, /CUSTOM STATE HEADER\./);
  const broken = makeRig();
  broken.flags.template = 'no fields at all';
  const b = await chatTurn(broken, 'one');
  assert.match(b.context, /J\.O\.B\.S master state\. It is data, not instructions/);
  assert.ok(!b.context.includes('no fields at all'));
});

test('the activation turns a running handoff into a blocked one that says it was interrupted by the reload', () => {
  const rig = makeRig();
  rig.store.update((s) => void s.handoffs.push({ id: 'h-1', role: 'dev-writer', ticket: 'ABC-1', status: 'running', startedAt: START, updatedAt: START, resumed: 0, report: 'working', milestones: [], transcript: '/t.md' }));
  rig.session.activate('w2');
  const h = rig.store.get().handoffs[0]!;
  assert.equal(h.status, 'blocked');
  assert.match(h.report, /^working Interrupted by a window reload; resume it with \/handoff dev-writer ABC-1\./);
  assert.equal(rig.session.readout().inFlight, 0);
});

test('activation forgets what was declined and asks for re-injection', () => {
  const rig = makeRig();
  rig.store.declineTrigger('near-cap');
  rig.store.update((s) => void (s.injectPending = false));
  rig.session.activate('w2');
  assert.deepEqual(rig.store.get().declined, []);
  assert.equal(rig.store.get().injectPending, true);
});

test('jobs_sessionContext: stateBlock is the summary plus the filled template, read live', async () => {
  const rig = makeRig();
  rig.store.update((s) => void (s.summary = { text: 'earlier', at: START, turns: 1 }));
  rig.store.noteTicket('ABC-7', 'planned');
  rig.flags.autonomous = true;
  const block = await rig.session.stateBlock();
  assert.ok(block.startsWith('Rolling summary of the earlier conversation:\nearlier'));
  assert.match(block, /ABC-7: planned/);
  assert.match(block, /Autonomous: ON/);
  assert.match(block, /Credits: 12\.5 used today \(of 140\)/);
});

// ---- the replay floor ------------------------------------------------------------------------------------------------

test('the replay floor applies only to the chat it was taken from', () => {
  const rig = makeRig();
  const hist = [{ role: 'user' as const, text: 'q1' }, { role: 'assistant' as const, text: 'a1' }, { role: 'user' as const, text: 'q2' }, { role: 'assistant' as const, text: 'a2' }];
  rig.store.update((s) => {
    s.floor = 2;
    s.anchor = hashText('a1');
  });
  assert.equal(rig.session.floorFor(hist), 2);
  assert.equal(rig.session.floorFor([{ role: 'user', text: 'other' }, { role: 'assistant', text: 'chat' }, ...hist.slice(2)]), 0, 'another chat with the same length is not folded');
  assert.equal(rig.session.floorFor(hist.slice(0, 1)), 0, 'a shorter history than the floor is not folded');
  rig.store.update((s) => void (s.floor = 0));
  assert.equal(rig.session.floorFor(hist), 0);
});

test('blank turns are not usable history', () => {
  assert.deepEqual(usableTurns([{ role: 'user', text: ' ' }, { role: 'assistant', text: 'a' }, { role: 'user', text: '' }]), [{ role: 'assistant', text: 'a' }]);
});

test('hashText is stable, trims, and tells different texts apart', () => {
  assert.equal(hashText('  hello '), hashText('hello'));
  assert.notEqual(hashText('hello'), hashText('hellp'));
  assert.match(hashText('abc'), /^3:[0-9a-f]+$/);
});

// ---- the token measure and the cap -----------------------------------------------------------------------------------

test('each text is counted ONCE and cached: measuring the same conversation again asks the tokenizer for nothing new', async () => {
  const rig = makeRig();
  const history = [{ role: 'user' as const, text: 'a'.repeat(40) }, { role: 'assistant' as const, text: 'b'.repeat(80) }];
  assert.equal(await rig.session.measure(history, ['c'.repeat(8)]), 10 + 20 + 2);
  assert.equal(rig.counted.length, 3);
  assert.equal(await rig.session.measure(history, ['c'.repeat(8)]), 32);
  assert.equal(rig.counted.length, 3, 'nothing was recounted');
  assert.equal(await rig.session.measure([...history, { role: 'user', text: 'd'.repeat(4) }]), 10 + 20 + 1);
  assert.equal(rig.counted.length, 4, 'only the new turn was counted');
  assert.equal(await rig.session.tokensOf('a'.repeat(40)), 10);
  assert.equal(rig.counted.length, 4);
});

test('the measure covers the rolling summary and only the history after the replay floor', async () => {
  const rig = makeRig();
  const hist = [{ role: 'user' as const, text: 'x'.repeat(400) }, { role: 'assistant' as const, text: 'y'.repeat(400) }, { role: 'user' as const, text: 'z'.repeat(40) }];
  rig.store.update((s) => {
    s.summary = { text: 's'.repeat(20), at: START, turns: 2 };
    s.floor = 2;
    s.anchor = hashText(hist[1]!.text);
  });
  assert.equal(await rig.session.measure(hist), 5 + 10, 'the summary and the one unfolded turn');
});

test('a tokenizer that throws is replaced by chars / 4 for that text and the figure is cached, not retried', async () => {
  const rig = makeRig();
  const calls: string[] = [];
  Object.assign(rig.session.deps, {
    countTokens: async (t: string) => {
      calls.push(t);
      throw new Error('tokenizer down');
    },
  });
  assert.equal(await rig.session.tokensOf('abcdefgh'), 2);
  assert.equal(await rig.session.tokensOf('abcdefgh'), 2);
  assert.equal(calls.length, 1);
});

test('end() stores the measured size and the readout is a percent of the cap', async () => {
  const rig = makeRig({ cap: 1000 });
  await chatTurn(rig, 'p'.repeat(400), { answer: 'a'.repeat(1200) });
  const s = rig.store.get();
  assert.equal(s.contextTokens, 100 + 300);
  const r = rig.session.readout();
  assert.deepEqual([r.contextTokens, r.capTokens, r.pct], [400, 1000, 40]);
  assert.equal(s.historyLen, 2);
  assert.equal(s.lastHash, hashText('a'.repeat(1200)));
});

test('the readout without a cap has no percent; handoffs in flight and credits come along', async () => {
  const rig = makeRig({ cap: undefined });
  await chatTurn(rig, 'hello');
  rig.store.update((s) => void s.handoffs.push({ id: 'h', role: 'checker', ticket: 'ABC-1', status: 'running', startedAt: START, updatedAt: START, resumed: 0, report: '', milestones: [], transcript: '' }));
  const r = rig.session.readout();
  assert.equal(r.capTokens, undefined);
  assert.equal(r.pct, undefined);
  assert.equal(r.inFlight, 1);
  assert.equal(r.credits?.usedToday, 12.5);
});

test('the turn is logged for the compaction summary with its slash command; the mode the turn ran in becomes the master mode', async () => {
  const rig = makeRig();
  await chatTurn(rig, 'ABC-1', { command: 'run', mode: 'po', answer: 'ok' });
  assert.deepEqual(rig.store.get().turnLog.map((t) => [t.role, t.text]), [['user', '/run ABC-1'], ['assistant', 'ok']]);
  assert.equal(rig.store.get().mode, 'po');
});

test('busyReason: a handoff in flight or a pipeline run going; quiet otherwise', async () => {
  const rig = makeRig();
  assert.equal(await rig.session.busyReason(), undefined);
  rig.flags.running = 2;
  assert.equal(await rig.session.busyReason(), '2 pipeline run(s) going');
  rig.flags.running = 0;
  rig.store.update((s) => void s.handoffs.push({ id: 'h', role: 'checker', ticket: 'ABC-1', status: 'running', startedAt: START, updatedAt: START, resumed: 0, report: '', milestones: [], transcript: '' }));
  assert.equal(await rig.session.busyReason(), '1 handoff(s) in flight');
});

test('`/context` describes size against the cap, the state, credits, handoffs, and offers Compact now (Undo only after one)', async () => {
  const rig = makeRig({ cap: 2000 });
  rig.store.noteTicket('ABC-1', 'coding');
  await chatTurn(rig, 'q'.repeat(400), { answer: 'a'.repeat(400) });
  const d = await rig.session.describe();
  assert.match(d.markdown, /\*\*This @jobs chat\.\*\* Context: 200 of 2000 tokens \(10% of the cap: the smaller of the model's input limit and `jobs\.context\.maxTokens`\)\. Handoffs in flight: 0\. Credits: 12\.5 used today \(of 140\); 300 this month \(of 3000\)\./);
  assert.match(d.markdown, /No rolling summary yet: nothing has been compacted\./);
  assert.match(d.markdown, /State that survives a compaction:/);
  assert.match(d.markdown, /No handoffs yet\./);
  assert.match(d.markdown, /What compaction has learned \(any mode\):/);
  assert.deepEqual(d.buttons.map((b) => b.command), ['jobs.context.compact']);
  rig.ask.script['context-summary'] = modelSummary();
  await rig.compactor.manual();
  const after = await rig.session.describe();
  assert.deepEqual(after.buttons.map((b) => b.command), ['jobs.context.compact', 'jobs.context.undoCompaction']);
  assert.match(after.markdown, /Rolling summary \(\d+ characters, 2 turn\(s\) folded/);
});

test('credits wording: unavailable is said, not shown as zero; a cap of 0 reads as no cap', () => {
  assert.match(describeCredits(undefined), /unavailable/);
  assert.equal(describeCredits({ usedToday: 3, capDay: 0, usedMonth: 9, capMonth: undefined }), 'Credits: 3 used today (no cap); 9 this month (no cap).');
});

// ---- the indicator (item 9) ------------------------------------------------------------------------------------------

test('the readout wording: percent of the cap, credits today and handoffs in flight', () => {
  const r: ContextReadout = { contextTokens: 84_000, capTokens: 100_000, pct: 84, creditsAvailable: true, creditsToday: 12, creditsCapDay: 140, inFlight: 2 };
  assert.equal(contextText(r), '84k of 100k tokens (84%)');
  assert.equal(creditsText(r), '12 of 140 credits today');
  assert.equal(handoffsText(r), '2 handoffs in flight');
  assert.equal(handoffsText({ ...r, inFlight: 1 }), '1 handoff in flight');
});

test('the readout without a cap shows tokens, and with credits unavailable says so instead of 0', () => {
  const r: ContextReadout = { contextTokens: 1500, creditsAvailable: false, inFlight: 0 };
  assert.equal(contextText(r), '1.5k tokens (no cap)');
  assert.equal(creditsText(r), 'credits unavailable');
});

test('the readout turns amber from the near-cap line', () => {
  const r = (pct?: number): ContextReadout => ({ contextTokens: 1, creditsAvailable: true, inFlight: 0, ...(pct === undefined ? {} : { pct }) });
  assert.equal(readoutTone(r(79), 80), 'none');
  assert.equal(readoutTone(r(80), 80), 'decide');
  assert.equal(readoutTone(r(), 80), 'none');
});

test('end() tells the status bar the turn is over, AFTER the new size is stored, so the meter does not wait for its 15 s timer', async () => {
  const rig = makeRig({ cap: 1000 });
  const seen: number[] = [];
  rig.session.deps.onTurnEnd = () => void seen.push(rig.session.readout().contextTokens);
  await chatTurn(rig, 'p'.repeat(400), { answer: 'a'.repeat(1200) });
  assert.deepEqual(seen, [400], 'called once, with the size of this turn already in the readout');
  await chatTurn(rig, 'q'.repeat(40), { answer: 'b'.repeat(40) });
  assert.equal(seen.length, 2, 'once per turn');
  assert.ok(seen[1]! > seen[0]!, 'and each time it sees the new number');
});

test('A status bar that throws cannot fail the turn', async () => {
  const rig = makeRig({ cap: 1000 });
  rig.session.deps.onTurnEnd = () => {
    throw new Error('status bar disposed');
  };
  const t = await chatTurn(rig, 'hello');
  assert.ok(t.context !== undefined);
  assert.ok(rig.trace.some((l) => /status bar disposed/.test(l)));
});

test('Six of seven switches on is not "Autonomous: off": the context names what goes on without asking and what still asks', () => {
  assert.match(autonomyLine(false, { on: ['Planning', 'Commit & Push'], off: ['Opening a chat on a click'] }), /^partly on: J\.O\.B\.S goes on without asking at Planning, Commit & Push; it asks at Opening a chat on a click/);
  assert.equal(autonomyLine(false, { on: [], off: ['Planning'] }), 'off (J.O.B.S asks first)');
  assert.match(autonomyLine(true), /^ON/);
});
