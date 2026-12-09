// The refinement pipeline (refineRun.ts): its own stages, bar and pills, never Development; its Approve is a J.O.B.S question.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryLedgerStore, WorkLedger } from '../cockpit/ledger.js';
import { questionOf, askAnswerText } from '../devagent/pipeline/question.js';
import { classifyRun } from '../queue/states.js';
import { refineBar, refineDispatchEnd, refinePostAsk, REFINE_STAGES, techRefineStartText } from './refineRun.js';
import type { TechRefinement } from './techRefine.js';

const T: TechRefinement = { key: 'ABC-5', goal: 'Shoppers see the delivery date', feasibility: 'feasible', summary: 'One endpoint and a label.', blockers: [], prerequisites: [], edgeCases: ['no date known'], risks: [], questions: [], size: 'S' };

test('the bar: done up to the stage, the stage current (waiting when it asks), the rest to do; posted is all done', () => {
  assert.deepEqual(REFINE_STAGES, ['context', 'investigate', 'questions', 'draft', 'approve', 'post']);
  assert.deepEqual(refineBar({ profile: 'dev', stage: 'questions' }, false).map((s) => s.state), ['done', 'done', 'current', 'todo', 'todo', 'todo']);
  assert.deepEqual(refineBar({ profile: 'dev', stage: 'approve' }, true).map((s) => `${s.name}:${s.state}`), ['Context:done', 'Investigate:done', 'Questions:done', 'Draft:done', 'Approve:waiting', 'Post:todo']);
  assert.ok(refineBar({ profile: 'po', stage: 'post', outcome: 'posted' }, false).every((s) => s.state === 'done'));
  assert.equal(refineBar({ profile: 'dev', stage: 'post', outcome: 'failed' }, false)[5]!.state, 'failed');
});

test('the Approve question shows the comment as it will be posted, Post it recommended; the agent is told J.O.B.S posts it', () => {
  const a = refinePostAsk(T, 'refine-by-devs');
  assert.equal(a.question, 'Post the technical refinement on ABC-5?');
  assert.match(a.context, /Technical refinement by the developers \(J\.O\.B\.S\): Feasible as written\.[\s\S]*Goal: Shoppers see the delivery date/);
  assert.match(a.context, /the refine-by-devs label comes off/);
  assert.deepEqual(a.options.map((o) => [o.id, !!o.recommended]), [['post', true], ['skip', false]]);
  const g = { gateId: 'g1', runId: 'refine-1', key: 'ABC-5', step: 'ask' as const, repos: [], title: a.question, message: a.context, openedAt: 0, ask: { ...a, purpose: 'refine-post' as const } };
  assert.equal(questionOf(g).kind, 'validation');
  // "Change it first" is Send back with instructions, its words written in the option's own box (a revise)
  assert.deepEqual(questionOf(g).options.map((o) => [o.label, o.answer.kind]), [['Post it', 'gate'], ['Do not post it', 'gate'], ['Send back with instructions', 'words']]);
  assert.match(askAnswerText(g, { action: 'choose', options: ['post'] }, 'the cockpit'), /J\.O\.B\.S posts the refinement on ABC-5 now[\s\S]*Do not record it again/);
  assert.match(askAnswerText(g, { action: 'revise', instructions: 'add the time zone' }, 'the chat'), /"add the time zone"\. Nothing was posted\. Change it as they said, then record it again with jobsTechRefinement/);
  assert.match(askAnswerText(g, { action: 'choose', options: ['skip'] }, 'the cockpit'), /chose not to post it/);
  assert.match(techRefineStartText('ABC-5'), /jobsAsk[\s\S]*jobsTechRefinement \(ticketKey ABC-5\)/);
});

test('a refinement is a run of its own: its stage is the row\'s pill (never a Development stage); posted, it leaves the queue; failed, it is Stopped', () => {
  let now = 1_000;
  const L = new WorkLedger(new MemoryLedgerStore(), () => now);
  const id = L.startRefine('ABC-5', 'dev', 'Delivery date', 'Dev - ABC-5');
  assert.equal(id, 'agent:refine:ABC-5');
  const pill = () => classifyRun(L.toRuns().find((r) => r.key === 'ABC-5')!, { now, me: 'me' });
  assert.equal(pill()!.label, 'Gathering');
  assert.ok(L.refineStage('ABC-5', 'investigate', 'reading'));
  assert.equal(pill()!.label, 'Investigating');
  assert.equal(L.refineOf('ABC-5')?.stage, 'investigate');
  now += 10;
  L.startRefine('ABC-5', 'dev', 'x');
  assert.equal(L.refineOf('ABC-5')?.stage, 'investigate', 'started again while it runs: it goes on where it is');
  L.refineStage('ABC-5', 'approve');
  assert.equal(pill()!.label, 'Approving');
  L.finishRefine('ABC-5', 'posted', 'Feasible as written');
  assert.equal(pill(), null, 'posted: nothing left for the person');
  assert.equal(L.refineOf('ABC-5'), undefined);
  assert.match(L.get(id)!.log ?? '', /\[jobs-refine\] Investigate: reading[\s\S]*\[jobs-refine\] posted: Feasible as written/);
  L.startRefine('ABC-6', 'po', 'Gift message', 'PO - ABC-6');
  L.finishRefine('ABC-6', 'failed', 'the story checker failed');
  const s = classifyRun(L.toRuns().find((r) => r.key === 'ABC-6')!, { now, me: 'me' })!;
  assert.deepEqual([s.group, s.label], ['needs-you', 'Stopped']);
  assert.equal(L.refineStage('ABC-6', 'post'), false, 'a refinement that is not running does not move');
});

test('Review A-09: a refinement whose dispatch came back held ends (with the reason) instead of staying Running with no job behind it', () => {
  const L = new WorkLedger(new MemoryLedgerStore(), () => 1_000);
  L.startRefine('ABC-5', 'po', 'ABC-5', 'PO - ABC-5');
  const ended = refineDispatchEnd({ status: 'held', message: 'the chat is waiting on you' });
  assert.deepEqual(ended?.outcome, 'not-posted');
  assert.match(ended!.text, /^not sent: the chat is waiting on you/);
  const pill = () => classifyRun(L.toRuns().find((r) => r.key === 'ABC-5')!, { now: 2_000, me: 'me' });
  assert.equal(pill()!.label, 'Gathering', 'opened as Running, with no job behind it');
  L.finishRefine('ABC-5', ended!.outcome, ended!.text);
  assert.notEqual(pill()?.label, 'Gathering', 'the row ended');
  assert.equal(L.refineOf('ABC-5')?.stage === 'context', false);
  assert.equal(refineDispatchEnd({ status: 'error', message: 'x' })?.outcome, 'failed');
  assert.equal(refineDispatchEnd({ status: 'ok' }), undefined);
});
