// the ticket's pipeline runs in its chat: the follower waits for the run's next question, its end, or a cap, and reports it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { followRun, LiveRuns, newActivity, stepReport, type FollowPorts } from './chatFollow.js';
import { GateRegistry, type PendingGate } from './gates.js';

const GATE = { runId: 'run-ABC-1', step: 'planning' as const, repos: [{ repo: 'acme/api', files: ['the plan'] }] };

function rig() {
  const gates = new GateRegistry(() => 1);
  const runs = new LiveRuns();
  let end!: (text: string) => void;
  const ended = new Promise<string>((r) => (end = r));
  const timers: (() => void)[] = [];
  const ports: FollowPorts = {
    pendingFor: (k) => gates.pendingFor(k),
    subscribe: (l) => gates.subscribe(l),
    live: (k) => runs.get(k),
    hold: (k) => runs.follow(k),
    wait: () => new Promise<void>((r) => timers.push(r)),
  };
  return { gates, runs, ports, end, ended, timers };
}

test('a question already pending is returned at once, also with no live run', async () => {
  const r = rig();
  r.gates.register({ ...GATE, key: 'ABC-1', title: 'J.O.B.S: approve the plan for ABC-1?', message: 'THE WHOLE PLAN' });
  const out = await followRun(r.ports, 'abc-1', 1000);
  assert.equal(out.kind, 'gate');
});

test('the follower waits for the run\'s next question; while it waits the run belongs to its chat', async () => {
  const r = rig();
  r.runs.add('ABC-1', r.ended, false);
  assert.equal(r.runs.chatOwns('ABC-1'), false, 'started outside a chat, nobody following');
  const waiting = followRun(r.ports, 'ABC-1', 1000);
  await Promise.resolve();
  assert.equal(r.runs.chatOwns('ABC-1'), true, 'a chat follows it now');
  r.gates.register({ ...GATE, key: 'XYZ-9', title: 'other', message: 'not this one' });
  r.gates.register({ ...GATE, key: 'ABC-1', title: 'J.O.B.S: approve the plan for ABC-1?', message: 'THE WHOLE PLAN' });
  const out = await waiting;
  assert.equal(out.kind === 'gate' && out.gate.message, 'THE WHOLE PLAN');
  assert.equal(r.runs.chatOwns('ABC-1'), false, 'released once it returned');
});

test('the run\'s end, the cap, and no run at all', async () => {
  const r = rig();
  r.runs.add('ABC-1', r.ended, true);
  assert.equal(r.runs.chatOwns('ABC-1'), true, 'a run started from its chat belongs to it');
  const capped = followRun(r.ports, 'ABC-1', 1000);
  await Promise.resolve();
  r.timers[0]!();
  assert.deepEqual(await capped, { kind: 'working' });
  const ending = followRun(r.ports, 'ABC-1', 1000);
  r.end('Delivered: pull request #7.');
  assert.deepEqual(await ending, { kind: 'ended', text: 'Delivered: pull request #7.' });
  await new Promise((res) => setTimeout(res, 0));
  assert.equal(r.runs.get('ABC-1'), undefined, 'an ended run is no longer live');
  assert.deepEqual(await followRun(r.ports, 'ABC-1', 1000), { kind: 'none' });
});

test('the report shows the new Activity (no install output) and the question in full with its ids', () => {
  const before = '08:47 [jobs-devagent] step research\n08:47 [jobs-devagent] setup: fetched origin';
  const after = `${before}\n08:47 [jobs-devagent] install output: YN0000 noise\n08:48 [jobs-devagent] plan written by a model`;
  const lines = newActivity(before, after);
  assert.deepEqual(lines, ['08:48 [jobs-devagent] plan written by a model']);
  const plan = `# Plan\n${'step\n'.repeat(2000)}`;
  const text = stepReport('ABC-1', { kind: 'gate', gate: { ...GATE, gateId: 'g3', key: 'ABC-1', title: 'J.O.B.S: approve the plan for ABC-1?', message: plan, openedAt: 1 } }, lines);
  assert.ok(text.includes(plan), 'the whole plan, not a part of it');
  assert.match(text, /Answer with jobsAnswerGate: runId run-ABC-1, gateId g3\./);
  assert.match(text, /What J\.O\.B\.S did for ABC-1 since your last call/);
  assert.match(stepReport('ABC-1', { kind: 'working' }, [], 'Development'), /still working on ABC-1 \(at Development\)[\s\S]*call jobsStartPipeline with ticketKey ABC-1 again[\s\S]*does not start a second run/);
});

test('A follow the chat cancelled ends at once and gives the run\'s questions back to the cockpit', async () => {
  const r = rig();
  r.runs.add('ABC-1', r.ended, false);
  let cancel!: () => void;
  const following = followRun({ ...r.ports, cancelled: new Promise<void>((res) => (cancel = res)) }, 'ABC-1', 1000);
  await Promise.resolve();
  assert.equal(r.runs.chatOwns('ABC-1'), true, 'followed: its questions go to the chat');
  cancel();
  assert.deepEqual(await following, { kind: 'working' });
  assert.equal(r.runs.chatOwns('ABC-1'), false, 'released: nobody listens in the chat any more');
});

test('A follow answers when the run moves to another step, not at its cap; the report says never to sleep', async () => {
  const r = rig();
  r.runs.add('ABC-1', r.ended, true);
  let move!: () => void;
  const following = followRun({ ...r.ports, moved: new Promise<void>((res) => (move = res)) }, 'ABC-1', 1000);
  move();
  assert.deepEqual(await following, { kind: 'working' });
  assert.match(stepReport('ABC-1', { kind: 'working' }, [], 'Tests'), /Never wait with sleep, a timer or a polling loop/);
});

test('The chat is given the card\'s own options, each with its exact answer', () => {
  const text = stepReport('ABC-1', { kind: 'gate', gate: { ...GATE, step: 'tests', gateId: 'g2', key: 'ABC-1', title: 'J.O.B.S: 1 test suite could not run', message: 'e2e could not run', openedAt: 1 } }, []);
  // Each option is answered by its own label; J.O.B.S maps it
  assert.match(text, /- "Run the tests again": jobsAnswerGate choice "Run the tests again"/);
  assert.match(text, /- "Send back with instructions": jobsAnswerGate choice "Send back with instructions", instructions = the person's words/);
  assert.match(text, /- "Go on, not verified": jobsAnswerGate choice "Go on, not verified"/);
  assert.match(text, /do not translate it to approve or decline yourself/);
  assert.match(text, /do not invent other options, and do not act on the change or run its suites yourself/);
});

test('A chat nobody has open is not asked; it keeps following and the card is answered', () => {
  const gate: PendingGate = { gateId: 'g2', runId: 'run-1', key: 'ABC-1', step: 'validation', repos: [{ repo: 'api', files: [] }], title: 'J.O.B.S: Validate the change?', message: 'diff', openedAt: 0 };
  const bg = stepReport('ABC-1', { kind: 'gate', gate }, [], 'Validation', { present: false });
  assert.match(bg, /on the ticket's card in the J\.O\.B\.S cockpit \(Needs input\)/);
  assert.match(bg, /do not ask it here \(no ask_user, no question in text\)\. Call jobsStartPipeline with ticketKey ABC-1 again right away/);
  assert.doesNotMatch(bg, /QUESTION>>>/);
  const here = stepReport('ABC-1', { kind: 'gate', gate }, [], 'Validation', { present: true });
  assert.match(here, /ask with ask_user, offering EXACTLY these options/, 'the person is in the chat: asked there too');
  assert.equal(stepReport('ABC-1', { kind: 'gate', gate }, [], 'Validation'), here, 'present is the default');
});

test('An agent\'s own question on the ticket is not a step of the run: the follow does not stop at it', async () => {
  const ask: PendingGate = { gateId: 'g9', runId: 'ask-1', key: 'ABC-1', step: 'ask', repos: [], title: 'Which rollout?', message: 'c', openedAt: 0 };
  const out = await followRun({ pendingFor: () => [ask], subscribe: () => () => undefined, live: () => ({ end: Promise.resolve('done'), chat: true, startedAt: 0 }), wait: () => new Promise(() => undefined) }, 'ABC-1', 10);
  assert.deepEqual(out, { kind: 'ended', text: 'done' });
});
