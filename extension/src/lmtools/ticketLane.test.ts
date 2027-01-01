import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callId, laneOf, TicketLanes, yieldLane } from './ticketLane.js';

const deferred = () => {
  let resolve!: (v: string) => void;
  const p = new Promise<string>((r) => (resolve = r));
  return { p, resolve };
};
const tick = () => new Promise((r) => setTimeout(r, 0));

test('a lane per ticket: writes naming a ticket or an ITSM record; reads, and calls naming none, take no lane', () => {
  assert.equal(laneOf('jobs_rewindPipeline', { ticketKey: 'abc-2061' }), 'ABC-2061');
  assert.equal(laneOf('jobs_itsmComment', { number: 'INC0012345' }), 'INC0012345');
  assert.equal(laneOf('jobs_handoffContext', { ticketKey: 'ABC-2061' }), undefined, 'a read');
  assert.equal(laneOf('jobs_poCreateBatch', { project: 'ABC' }), undefined, 'a project is not a ticket');
  const folder = laneOf('jobs_pushChatJob', { worktree: 'C:\\work\\web-fix\\', action: 'send' });
  assert.ok(folder, 'a chat job with no ticket: its folder is the lane');
  assert.equal(laneOf('jobs_pushChatJob', { worktree: 'c:/work/web-fix', action: 'check' }), folder, 'the same folder, written another way');
  assert.notEqual(laneOf('jobs_pushChatJob', { worktree: 'C:/work/api-fix', action: 'send' }), folder);
  assert.equal(laneOf('jobs_pushChatJob', { worktree: 'C:/work/web-fix', ticketKey: 'abc-7' }), 'ABC-7', 'with a ticket, the ticket is the lane');
  assert.equal(callId('jobs_answerGate', { a: 1, b: 2, _jobsChat: 'x' }), callId('jobs_answerGate', { b: 2, a: 1 }), 'order and J.O.B.S\'s own keys do not matter');
});

test('writes on one ticket run one at a time, in order; another ticket never waits', async () => {
  const lanes = new TicketLanes(60_000);
  const order: string[] = [];
  const a = deferred();
  const first = lanes.run('ABC-1', 'x', 'jobs_startPipeline', async () => (order.push('start'), a.p));
  const second = lanes.run('ABC-1', 'y', 'jobs_rewindPipeline', async () => (order.push('rewind'), 'rewound'));
  const other = await lanes.run('ABC-2', 'z', 'jobs_answerGate', async () => (order.push('other'), 'answered'));
  assert.equal(other, 'answered');
  await tick();
  assert.deepEqual(order, ['start', 'other'], 'the rewind waits for the start; ABC-2 does not');
  assert.deepEqual(lanes.busy().find((b) => b.lane === 'ABC-1')?.tools, ['jobs_startPipeline', 'jobs_rewindPipeline']);
  a.resolve('started');
  assert.equal(await first, 'started');
  assert.match(await second, /rewound$/);
  assert.deepEqual(order, ['start', 'other', 'rewind']);
});

test('the same call made again while it runs is joined: done once, both get its answer', async () => {
  const lanes = new TicketLanes(60_000);
  let runs = 0;
  const a = deferred();
  const one = lanes.run('ABC-1', 'same', 'jobs_answerGate', async () => (runs++, a.p));
  const two = lanes.run('ABC-1', 'same', 'jobs_answerGate', async () => (runs++, 'twice'));
  a.resolve('approved');
  assert.equal(await one, 'approved');
  assert.match(await two, /^approved\n\n\(The same call was already running/);
  assert.equal(runs, 1);
});

test('a call that only follows its run gives the lane back: the next write goes at once', async () => {
  const lanes = new TicketLanes(60_000);
  const follow = deferred();
  const start = lanes.run('ABC-1', 's', 'jobs_startPipeline', async () => {
    yieldLane();
    return follow.p;
  });
  const answered = await lanes.run('ABC-1', 'g', 'jobs_answerGate', async () => 'answered');
  assert.equal(answered, 'answered', 'not held by the follow');
  follow.resolve('ended');
  assert.equal(await start, 'ended');
});

test('a call cancelled while it waits, or waiting past the limit, runs nothing and frees the lane', async () => {
  const lanes = new TicketLanes(30);
  const a = deferred();
  void lanes.run('ABC-1', 'x', 'jobs_pushChatJob', () => a.p);
  let ran = false;
  const late = await lanes.run('ABC-1', 'y', 'jobs_rewindPipeline', async () => ((ran = true), 'x'));
  assert.match(late, /^Not run: ABC-1 is still busy with jobs_pushChatJob/);
  let cancel!: () => void;
  const cancelled = lanes.run('ABC-1', 'z', 'jobs_syncPipeline', async () => ((ran = true), 'x'), { cancelled: new Promise<void>((r) => (cancel = r)) });
  cancel();
  assert.match(await cancelled, /^Not run: the call was cancelled/);
  assert.equal(ran, false);
  a.resolve('pushed');
  assert.equal(await lanes.run('ABC-1', 'w', 'jobs_resolveThreads', async () => 'resolved'), 'resolved', 'the lane is free again');
});

test('a cockpit click on the ticket takes its turn behind a tool\'s change and is never dropped', async () => {
  const lanes = new TicketLanes(10);
  const push = deferred();
  const order: string[] = [];
  void lanes.run('ABC-1', 'p', 'jobs_pushChatJob', async () => (order.push('push'), push.p));
  const click = lanes.serial('abc-1', 'cockpit:rewind', async () => (order.push('rewind'), 42));
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(order, ['push'], 'still waiting, past the tools\' limit: a click is not dropped');
  push.resolve('pushed');
  assert.equal(await click, 42);
  assert.deepEqual(order, ['push', 'rewind']);
});

test('a click behind a tool that never ends gives up, says what holds the ticket, and does not let the next one jump the queue', async () => {
  const lanes = new TicketLanes(50);
  let end!: (s: string) => void;
  const stuck = lanes.run('ABC-1', 'a', 'jobs_pushChatJob', () => new Promise<string>((r) => (end = r)));
  let clicked = false;
  await assert.rejects(lanes.serial('abc-1', 'cockpit:rewind', async () => void (clicked = true), 20), /ABC-1 is still busy with jobs_pushChatJob after 1 min, so nothing was changed/);
  assert.equal(clicked, false);
  const order: string[] = [];
  const next = lanes.serial('ABC-1', 'cockpit:rewind', async () => void order.push('next'), 5_000);
  order.push('tool ends');
  end('done');
  await Promise.all([stuck, next]);
  assert.deepEqual(order, ['tool ends', 'next']);
  assert.deepEqual(lanes.busy(), []);
});
