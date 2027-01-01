// A flow begins a piece of work through the cockpit's own functions, and then only looks at it until it has ended.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Recipe } from '../flows/lines.js';
import type { QueueItem } from '../queue/states.js';
import type { Move } from './core.js';
import { workPort, type WorkPorts, type WorkSeen } from './work.js';

const MIN = 60_000;
const T0 = Date.parse('2027-01-04T10:00:00Z');
const PR = { ticket: 'ABC-1', pr: 'acme/widget-app#7' };

function rig(more: Partial<WorkPorts> = {}) {
  const w = { now: T0, seen: undefined as WorkSeen | undefined, item: { id: 'i1', kind: 'pr', stateId: 'needs-review', ref: { repo: 'acme/widget-app', number: 7 } } as unknown as QueueItem | undefined, moves: [] as Move[], assigned: [] as [string, string | undefined][], merged: undefined as number | undefined, open: undefined as boolean | undefined, carried: { ok: true } as { ok: boolean; why?: string } };
  const port = workPort({
    item: () => w.item, free: (k) => k === 'ABC-9', carry: async (m) => (w.moves.push(m), w.carried), seen: () => w.seen, assign: async (s, f) => void w.assigned.push([s, f]),
    mergedAt: () => w.merged, open: () => w.open, credits: () => 30, now: () => w.now, ...more,
  });
  return { w, port };
}
const seen = (status: WorkSeen['status'], updatedAt: number, why?: string): WorkSeen => ({ status, startedAt: updatedAt, updatedAt, ...(why ? { why } : {}) });
const own = { flow: 'mine' } as Recipe;

test('it is begun once, with the flow it follows said before; a start that failed follows no flow any more', async () => {
  const { w, port } = rig();
  assert.deepEqual(await port.begin('dev', { ticket: 'abc-9' }, own), { ok: true });
  assert.deepEqual([w.moves[0]!.do, w.moves[0]!.key, 'free' in w.moves[0]!], ['start', 'ABC-9', true], 'a ticket nobody has becomes the person\'s first');
  assert.deepEqual(w.assigned, [['ABC-9', 'mine']]);
  w.carried = { ok: false, why: 'the kill switch is on' };
  assert.deepEqual(await port.begin('dev', { ticket: 'ABC-2' }, own), { ok: false, why: 'the kill switch is on' });
  assert.deepEqual(w.assigned.at(-1), ['ABC-2', undefined]);
  await port.begin('dev', { ticket: 'ABC-3' }, { flow: 'development' } as Recipe);
  assert.deepEqual(w.assigned.at(-1), ['ABC-3', undefined], 'the basic one needs no name');
  const n = w.moves.length;
  w.seen = seen('running', T0);
  assert.deepEqual(await port.begin('dev', { ticket: 'ABC-2' }, own), { ok: true });
  assert.equal(w.moves.length, n, 'it runs already: nothing is started twice');
});

test('what is not there is said in words, and nothing starts', async () => {
  const { w, port } = rig();
  assert.match((await port.begin('dev', {})).why!, /names no ticket/);
  assert.match((await port.begin('review', { ticket: 'ABC-1' })).why!, /names no pull request/);
  w.item = undefined;
  assert.match((await port.begin('review', PR)).why!, /is not in the queue/);
  assert.deepEqual(w.moves, []);
});

test('a development ends where its flow ends: at its last step, or when its pull request was merged', async () => {
  const { w, port } = rig();
  const at = (r?: Partial<Recipe>) => port.stands('dev', { ticket: 'ABC-1' }, T0, { ...own, ...r } as Recipe);
  assert.equal(await at(), undefined, 'it was only begun');
  w.now = T0 + 11 * MIN;
  assert.equal(await at(), 'gone', 'no sign of it after ten minutes');
  w.seen = seen('done', T0 - 60 * MIN);
  assert.equal(await at(), 'gone', 'the record of an earlier run is not this one');
  w.seen = seen('failed', T0 + MIN, 'a check is red');
  assert.equal(await at(), undefined, 'a development that stopped goes on, or asks, by itself');
  w.seen = seen('done', T0 + 5 * MIN);
  assert.deepEqual(await at(), { over: 'done', credits: 30 });
  assert.equal(await at({ toMerge: true }), undefined, 'done, and its pull request still waits');
  w.open = false;
  assert.equal(await at({ toMerge: true }), undefined, 'GitHub lists a new pull request a while later');
  w.now = T0 + 30 * MIN;
  assert.match(((await at({ toMerge: true })) as { why: string }).why, /not open any more/);
  w.merged = T0 + 20 * MIN;
  assert.deepEqual(await at({ toMerge: true }), { over: 'done', why: 'Merged.', credits: 30 });
});

test('a review has ended when the pull request shows it; a refinement or a repair when its record says so', async () => {
  const { w, port } = rig();
  const review = () => port.stands('review', PR, T0);
  assert.equal(await review(), undefined);
  w.seen = seen('done', T0 + MIN);
  assert.equal(await review(), undefined, 'the agent ended, and the verdict is not on GitHub yet');
  w.item = { ...w.item!, stateId: 'reviewed' } as QueueItem;
  assert.deepEqual(await review(), { over: 'done' });
  w.seen = seen('failed', T0 + MIN, 'GitHub said no');
  assert.deepEqual(await port.stands('refine', PR, T0), { over: 'failed', why: 'GitHub said no' });
  w.seen = seen('done', T0 + MIN);
  assert.deepEqual(await port.stands('fix', PR, T0), { over: 'done' });
  w.now = T0 + MIN + 5_000;
  assert.equal(await port.stands('address', PR, T0), undefined, 'its first reading ended: the chat opens the next record');
  w.now = T0 + 5 * MIN;
  assert.deepEqual(await port.stands('address', PR, T0), { over: 'done' });
});

test('a review and an answer to one count as a round of the pull request; a repair does not, and a start that failed does not', async () => {
  const rounds: string[] = [];
  const { w, port } = rig({ round: async (m) => void rounds.push(m.do) });
  await port.begin('address', PR);
  await port.begin('review', PR);
  await port.begin('fix', PR);
  w.carried = { ok: false, why: 'no agent took it' };
  await port.begin('address', PR);
  assert.deepEqual(rounds, ['address', 'review']);
});
