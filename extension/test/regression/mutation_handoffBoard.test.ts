// Mutation-killing tests for src/handoff/{board,brief,report,runners,command}.ts (see mutation/REPORT.md for the survivors left, each justified there).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { makeRig, type Rig } from '../../src/context/testRig';
import { HandoffBoard, type RoleRunner } from '../../src/handoff/board';
import { DEFAULT_TEMPLATES, renderBrief } from '../../src/handoff/brief';
import { runHandoffCommand } from '../../src/handoff/command';
import { entryText, parseReport } from '../../src/handoff/report';
import { parseHandoffArgs, toolRunners } from '../../src/handoff/runners';
import { setTunableSource } from '../../src/resilience/tunables';
import type { HandoffRole } from '../../src/context/types';
import { GOAL_MAX_CHARS } from '../../src/review/siblings';

afterEach(() => setTunableSource(undefined));
const MIN = 60_000;
const NL = String.fromCharCode(10);

function boardOf(rig: Rig, run: RoleRunner['run'] = async () => 'STATUS: done') {
  return new HandoffBoard({ store: rig.store, now: () => rig.clock.t, templates: async () => undefined, transcripts: rig.transcripts, trace: (l) => void rig.trace.push(l), runner: () => ({ run }) });
}

// ---- finding a handoff -----------------------------------------------------------------------------------------------------

test('the latest handoff of a role and ticket is the newest, and a fresh one is fresh up to exactly the limit', async () => {
  const rig = makeRig();
  const board = boardOf(rig);
  const a = await board.start({ role: 'docs', ticket: 'ABC-1', goal: 'g' });
  rig.clock.t += 300 * MIN;
  const b = await board.start({ role: 'docs', ticket: 'ABC-1', goal: 'g' });
  assert.notEqual(a.entry.id, b.entry.id);
  assert.equal(board.latest('docs', 'ABC-1')?.id, b.entry.id);
  rig.clock.t = b.entry.updatedAt + 120 * MIN;
  assert.equal(board.findFresh('docs', 'ABC-1')?.id, b.entry.id, 'exactly the limit is still fresh');
  rig.clock.t += 1;
  assert.equal(board.findFresh('docs', 'ABC-1'), undefined);
});

// ---- opening a handoff for a chat -------------------------------------------------------------------------------------------

test('open() by id returns that handoff untouched; an unknown id makes a new one', async () => {
  const rig = makeRig();
  const board = boardOf(rig);
  const a = await board.open({ role: 'reviewer', ticket: 'PR-1', goal: 'a/b#1' });
  const b = await board.open({ role: 'dev-writer', ticket: 'ABC-2', goal: 'g' });
  const again = await board.open({ id: b.entry.id, role: 'reviewer', ticket: 'PR-1', goal: 'a/b#1' });
  assert.deepEqual([again.entry.id, again.created], [b.entry.id, false]);
  const fresh = await board.open({ id: 'h-nope', role: 'docs', ticket: 'ABC-3', goal: 'g' });
  assert.equal(fresh.created, true);
  assert.notEqual(fresh.entry.id, a.entry.id);
  assert.equal(rig.store.get().handoffs.length, 3);
});

test('a new opened handoff has its opening milestone, keeps the goal only when it says more than the ticket, and cuts it at GOAL_MAX_CHARS (the PR list of a unified review)', async () => {
  const rig = makeRig();
  const board = boardOf(rig);
  const a = await board.open({ role: 'docs', ticket: 'ABC-1', goal: 'ABC-1' });
  assert.equal('goal' in a.entry, false);
  assert.deepEqual(a.entry.milestones.map((m) => m.name), ['opened in its own chat']);
  const b = await board.open({ role: 'docs', ticket: 'ABC-2', goal: '' });
  assert.equal('goal' in b.entry, false);
  const c = await board.open({ role: 'docs', ticket: 'ABC-3', goal: 'x'.repeat(GOAL_MAX_CHARS + 100) });
  assert.equal(c.entry.goal!.length, GOAL_MAX_CHARS);
  assert.match(rig.transcripts.files.get(b.entry.id)!, /<<<HANDOFF_GOAL\s+ABC-2\s+HANDOFF_GOAL>>>/, 'an empty goal falls back to the ticket in the brief');
  assert.ok(rig.trace.some((l) => /opened docs on ABC-1 in its own chat/.test(l)));
});

test('the master keeps at most handoff.entriesMax handoffs when chats are opened, newest last', async () => {
  setTunableSource((k) => (k === 'handoff.entriesMax' ? 5 : undefined));
  const rig = makeRig();
  const board = boardOf(rig);
  for (let i = 1; i <= 7; i++) await board.open({ role: 'docs', ticket: `ABC-${i}`, goal: 'g' });
  assert.deepEqual(rig.store.get().handoffs.map((h) => h.ticket), ['ABC-3', 'ABC-4', 'ABC-5', 'ABC-6', 'ABC-7']);
  await board.open({ role: 'docs', ticket: 'ABC-7', goal: 'g' });
  assert.equal(rig.store.get().handoffs.length, 5);
});

// ---- concluding in a chat ----------------------------------------------------------------------------------------------------

test('a conclusion goes to the handoff it names and only to that one, flattened and cut', async () => {
  const rig = makeRig();
  const board = boardOf(rig);
  const a = await board.open({ role: 'docs', ticket: 'ABC-1', goal: 'g' });
  const b = await board.open({ role: 'docs', ticket: 'ABC-2', goal: 'g' });
  const r = board.concludeInChat(b.entry.id, '  decided   to\n go ahead  ');
  assert.equal(r?.id, b.entry.id);
  const [x, y] = rig.store.get().handoffs;
  assert.deepEqual(x!.milestones.map((m) => m.name), ['opened in its own chat']);
  assert.equal(y!.milestones.at(-1)!.note, 'decided to go ahead');
  assert.equal(y!.report.endsWith(' Chat: decided to go ahead'), true);
  void a;
  const long = board.concludeInChat(b.entry.id, 'z'.repeat(1000))!;
  assert.ok(long.report.length <= 900);
  assert.match(long.report, / Chat: z{160}$/, 'the conclusion is cut at handoff.chatConclusionChars');
  assert.equal((long.report.match(/ Chat: /g) ?? []).length, 1);
  const before = JSON.stringify(rig.store.get().handoffs);
  assert.equal(board.concludeInChat(b.entry.id, '   ')?.id, b.entry.id);
  assert.equal(JSON.stringify(rig.store.get().handoffs), before, 'a blank conclusion changes nothing');
  assert.equal(board.concludeInChat('h-nope', 'x'), undefined);
});

test('a report that is long is cut at the report cap once a conclusion is added', async () => {
  const rig = makeRig();
  const board = boardOf(rig);
  const a = await board.open({ role: 'docs', ticket: 'ABC-1', goal: 'g' });
  rig.store.update((s) => void (s.handoffs[0]!.report = 'r'.repeat(890)));
  const r = board.concludeInChat(a.entry.id, 'decided something fairly long indeed')!;
  assert.equal(r.report.length, 900);
});

test('flushing a handoff that has no open batch, or batches of two handoffs, changes only what it should', async () => {
  const rig = makeRig();
  const board = boardOf(rig);
  const a = await board.open({ role: 'docs', ticket: 'ABC-1', goal: 'g' });
  const b = await board.open({ role: 'docs', ticket: 'ABC-2', goal: 'g' });
  board.flush(a.entry.id);
  board.milestone(a.entry.id, 'm-a', 'n');
  board.milestone(b.entry.id, 'm-b', 'n');
  board.flush(b.entry.id);
  const [x, y] = rig.store.get().handoffs;
  assert.deepEqual(x!.milestones.map((m) => m.name), ['opened in its own chat']);
  assert.deepEqual(y!.milestones.map((m) => m.name), ['opened in its own chat', 'm-b']);
  board.flush('h-nope');
});

// ---- starting --------------------------------------------------------------------------------------------------------------

test('a handoff named by id resumes that exact one, whatever its age', async () => {
  const rig = makeRig();
  const board = boardOf(rig);
  const a = await board.start({ role: 'docs', ticket: 'ABC-1', goal: 'g' });
  const other = await board.start({ role: 'docs', ticket: 'ABC-2', goal: 'g' });
  rig.clock.t += 1000 * MIN;
  const r = await board.start({ id: a.entry.id, role: 'docs', ticket: 'ABC-1', goal: 'g' });
  assert.deepEqual([r.how, r.entry.id, r.entry.resumed], ['resumed', a.entry.id, 1]);
  assert.equal(rig.store.get().handoffs.find((h) => h.id === other.entry.id)!.resumed, 0);
});

test('start keeps the goal only when it says more than the ticket, cut at GOAL_MAX_CHARS; a goal that is the ticket adds none', async () => {
  const rig = makeRig();
  const board = boardOf(rig);
  const a = await board.start({ role: 'docs', ticket: 'ABC-1', goal: 'ABC-1' });
  assert.equal('goal' in a.entry, false);
  const b = await board.start({ role: 'docs', ticket: 'ABC-2', goal: '' });
  assert.equal('goal' in b.entry, false);
  const c = await board.start({ role: 'docs', ticket: 'ABC-3', goal: 'y'.repeat(GOAL_MAX_CHARS + 100) });
  assert.equal(c.entry.goal!.length, GOAL_MAX_CHARS);
});

test('the master keeps at most handoff.entriesMax handoffs when work is started', async () => {
  setTunableSource((k) => (k === 'handoff.entriesMax' ? 5 : undefined));
  const rig = makeRig();
  const board = boardOf(rig);
  for (let i = 1; i <= 6; i++) await board.start({ role: 'docs', ticket: `ABC-${i}`, goal: 'g' });
  assert.equal(rig.store.get().handoffs.length, 5);
});

test('a failed start leaves no ticket stage behind, and says so in the trace when it works', async () => {
  const rig = makeRig();
  const none = new HandoffBoard({ store: rig.store, now: () => rig.clock.t, templates: async () => undefined, transcripts: rig.transcripts, trace: () => undefined, runner: () => undefined });
  await none.start({ role: 'docs', ticket: 'ABC-1', goal: 'g' });
  const boom = boardOf(rig, async () => {
    throw new Error('x');
  });
  await boom.start({ role: 'docs', ticket: 'ABC-2', goal: 'g' });
  assert.deepEqual(rig.store.get().tickets, []);
  await boardOf(rig).start({ role: 'docs', ticket: 'ABC-3', goal: 'g' });
  assert.ok(rig.trace.some((l) => /started docs on ABC-3/.test(l)));
});

test('a milestone note without a batch is cut at 80 characters, and a report without a milestone keeps the one reached', async () => {
  const rig = makeRig();
  const a = await boardOf(rig, async () => 'STATUS: done' + NL + 'MILESTONE: final milestone' + NL + 'SUMMARY: ' + 's'.repeat(200)).start({ role: 'docs', ticket: 'ABC-1', goal: 'g' });
  assert.equal(a.entry.milestone, 'final milestone');
  assert.equal(a.entry.milestones[0]!.note.length, 80);
  const b = await boardOf(rig, async (_b, _i, hooks) => {
    void _b;
    void _i;
    hooks.milestone('reached by events', 'n');
    return 'STATUS: done' + NL + 'SUMMARY: s';
  }).start({ role: 'docs', ticket: 'ABC-2', goal: 'g' });
  assert.equal(b.entry.milestone, 'reached by events');
});

test('a pull request named only by number or by words delivers the ticket', async () => {
  for (const out of ['see #42', 'a pull request was opened', 'PR 7 is up']) {
    const rig = makeRig();
    const r = await boardOf(rig, async () => ['STATUS: done', 'MILESTONE: m', 'OUTPUTS: ' + out].join(NL)).start({ role: 'dev-writer', ticket: 'ABC-1', goal: 'g' });
    assert.equal(rig.store.get().tickets[0]!.stage, 'delivered (PR opened)', out);
    void r;
  }
  const rig = makeRig();
  await boardOf(rig, async () => ['STATUS: done', 'MILESTONE: m', 'OUTPUTS: nothing opened'].join(NL)).start({ role: 'dev-writer', ticket: 'ABC-1', goal: 'g' });
  assert.equal(rig.store.get().tickets[0]!.stage, 'dev-writer: done');
});

// ---- brief ---------------------------------------------------------------------------------------------------------------------

test('a brief with no inputs or constraints says so, and a brief exactly at the cap is not shortened', () => {
  const text = renderBrief(DEFAULT_TEMPLATES, { role: 'docs', ticket: 'ABC-1', goal: 'g' });
  assert.match(text, /Inputs you can rely on:\n- none beyond the ticket/);
  assert.ok(!text.includes('Stryker'));
  setTunableSource((k) => (k === 'handoff.briefMaxChars' ? text.length : undefined));
  assert.equal(renderBrief(DEFAULT_TEMPLATES, { role: 'docs', ticket: 'ABC-1', goal: 'g' }), text);
});

// ---- report --------------------------------------------------------------------------------------------------------------------

test('report lines: bullets and spaces are dropped from the front only, "none" only when it is the whole line', () => {
  const r = parseReport(['STATUS: done', 'OUTPUTS:', '  -- draft-v2: /t/a  ', '* iphone', '- none of them', '- None.'].join(NL))!;
  assert.deepEqual(r.outputs, ['draft-v2: /t/a', 'iphone', 'none of them']);
});

test('a key counts only at the start of a line, with the colon right after the word and optional spaces', () => {
  assert.equal(parseReport('see STATUS: done'), undefined);
  assert.equal(parseReport('xxSTATUS: done'), undefined);
  assert.equal(parseReport('STATUS : done')?.status, 'done');
  assert.equal(parseReport('STATUS:done')?.status, 'done');
  assert.equal(parseReport('   status: done')?.status, 'done');
  assert.equal(parseReport('STATUSx: done'), undefined);
  assert.equal(parseReport('noise before' + NL + 'STATUS: done')?.status, 'done');
});

test('the summary is trimmed and a text exactly at the cap is not cut', () => {
  assert.equal(parseReport('STATUS: done' + NL + 'SUMMARY: ok   ' + NL + NL + '   ')?.summary, 'ok');
  setTunableSource((k) => (k === 'handoff.reportMaxChars' ? 200 : undefined));
  const base = { status: 'done' as const, milestone: '', outputs: [], open: [], next: '', shaped: true };
  const exact = entryText({ ...base, summary: 's'.repeat(200 - 'DONE: '.length) });
  assert.equal(exact.length, 200);
  assert.ok(!exact.endsWith('…'));
});

// ---- runners and the command ----------------------------------------------------------------------------------------------------

test('each role starts at its own first milestone and ends at its own last', async () => {
  const seen: Record<string, string[]> = {};
  const runners = toolRunners(async () => 'text');
  const expected: Record<string, string[]> = {
    'dev-writer': ['edits proposed', 'edits applied to the working tree'],
    checker: ['plan read', 'result reported'],
    reviewer: ['diff read', 'review drafted'],
    'po-refiner': ['story read', 'questions drafted'],
    docs: ['sources found', 'answer drafted'],
  };
  for (const role of Object.keys(expected) as HandoffRole[]) {
    seen[role] = [];
    await runners[role]!.run('b', { role, ticket: 'ABC-1', goal: role === 'reviewer' ? 'a/b#1' : 'g' }, { milestone: (n) => void seen[role]!.push(n) });
    assert.deepEqual(seen[role], expected[role], role);
  }
});

test('a goal with spaces around the ticket key is the key alone; a refusal is one tidy line', async () => {
  const calls: Record<string, unknown>[] = [];
  const r = toolRunners(async (_n, input) => (calls.push(input), 'ok'));
  await r['dev-writer']!.run('b', { role: 'dev-writer', ticket: 'ABC-1', goal: '  ABC-1  ' }, { milestone: () => undefined });
  assert.deepEqual(calls[0], { ticketKey: 'ABC-1' });
  const refused = toolRunners(async () => '  J.O.B.S is stopped.\n\n   Nothing was run.  ');
  const text = await refused.checker!.run('b', { role: 'checker', ticket: 'ABC-1', goal: 'g' }, { milestone: () => undefined });
  assert.equal(text.split(NL)[2], 'SUMMARY: J.O.B.S is stopped. Nothing was run.');
});

test('/handoff arguments are trimmed', () => {
  assert.deepEqual(parseHandoffArgs('   dev ABC-1   fix it   '), { role: 'dev-writer', ticket: 'ABC-1', goal: 'fix it' });
  assert.deepEqual(parseHandoffArgs('dev ABC-1 '), { role: 'dev-writer', ticket: 'ABC-1', goal: 'ABC-1' });
});

test('/handoff on a handoff already running says so, with no buttons; one named by id resumes that one', async () => {
  const rig = makeRig();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const deps = { store: rig.store, now: () => rig.clock.t, trace: () => undefined, templates: async () => undefined, transcripts: rig.transcripts };
  const first = runHandoffCommand(deps, 'docs ABC-1 g', async () => {
    await gate;
    return 'STATUS: done';
  });
  await new Promise((r) => setTimeout(r, 5));
  const second = await runHandoffCommand(deps, 'docs ABC-1 g', async () => 'STATUS: done');
  assert.deepEqual(second.buttons, []);
  assert.match(second.markdown, /^docs is already working on ABC-1; its report arrives when it reaches a milestone\.$/);
  release();
  await first;
  const id = rig.store.get().handoffs[0]!.id;
  rig.clock.t += 1000 * MIN;
  const bound = await runHandoffCommand(deps, 'docs ABC-1 g', async () => 'STATUS: done', { id });
  assert.match(bound.markdown, /^Resumed the docs handoff/);
  assert.equal(rig.store.get().handoffs.length, 1);
});

test('of two fresh handoffs for the same role and ticket the newer is the fresh one', () => {
  const rig = makeRig();
  const board = boardOf(rig);
  const mk = (id: string) => ({ id, role: 'docs' as const, ticket: 'ABC-1', status: 'done' as const, startedAt: 1, updatedAt: rig.clock.t, resumed: 0, report: '', milestones: [], transcript: '' });
  rig.store.update((s) => void s.handoffs.push(mk('old'), mk('new')));
  assert.equal(board.findFresh('docs', 'ABC-1')?.id, 'new');
});

test('starting a handoff by id touches that handoff, and finishing one touches only itself', async () => {
  const rig = makeRig();
  let n = 0;
  const board = boardOf(rig, async () => `STATUS: done${NL}MILESTONE: m${NL}SUMMARY: report ${++n}`);
  const a = await board.start({ role: 'docs', ticket: 'ABC-1', goal: 'g' });
  const b = await board.start({ role: 'docs', ticket: 'ABC-2', goal: 'g' });
  const [x, y] = rig.store.get().handoffs;
  assert.match(x!.report, /report 1/);
  assert.match(y!.report, /report 2/);
  rig.clock.t += 1000 * MIN;
  const again = await board.start({ id: b.entry.id, role: 'docs', ticket: 'ABC-2', goal: 'g' });
  assert.equal(again.entry.id, b.entry.id);
  assert.equal(again.how, 'resumed');
  assert.match(rig.store.get().handoffs[0]!.report, /report 1/, 'the first handoff was not touched');
  assert.equal(rig.store.get().handoffs[0]!.resumed, 0);
  void a;
});

test('"none" drops a line only when it is the whole line', () => {
  assert.deepEqual(parseReport(['STATUS: done', 'OPEN:', '- was none', '- none'].join(NL))!.open, ['was none']);
});
