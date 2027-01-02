import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { QueueItem } from '../queue/states.js';
import { lanes, nextMoves, noteTry, NO_MEMORY, stoppedShort, TRIES, type FlowInput, type FlowMemory } from './core.js';

const run = (over: Partial<QueueItem> = {}): QueueItem => ({ id: 'run:ABC-1', kind: 'run', key: 'ABC-1', title: 'A change', state: 'Stopped', stateId: 'needs-gate', group: 'needs', reason: 'the run stopped at Development and waits for you', stage: 'Development', ref: { key: 'ABC-1' }, ...over }) as unknown as QueueItem;
const input = (it: QueueItem, memory: FlowMemory = NO_MEMORY, now = 1_000_000_000): FlowInput => ({ items: [it], tickets: [], mine: () => true, keyOf: (x) => x.ref.key, memory, settings: { atOnce: 3, withPeople: 8, free: false }, now });

test('a run that stopped short goes on by itself, three times, and only then it is a question', () => {
  let mem = NO_MEMORY;
  let now = 1_000_000_000;
  for (let n = 1; n <= TRIES; n++) {
    const i = input(run(), mem, now);
    assert.equal(lanes(i)[0]!.state, 'run', `before try ${n} it does not ask`);
    const [m] = nextMoves(i);
    assert.deepEqual(m, { do: 'resume', key: 'ABC-1', itemId: 'run:ABC-1' });
    mem = noteTry(noteTry(mem, m!, now), m!, now, { ok: true });
    assert.deepEqual(nextMoves(input(run(), mem, now + 1000)), [], 'not again at once');
    now += 11 * 60_000;
  }
  const after = input(run(), mem, now);
  assert.equal(lanes(after)[0]!.state, 'need');
  assert.match(lanes(after)[0]!.caption, /tries failed/);
  assert.deepEqual(nextMoves(after), []);
});

test('a run that asks something is the person\'s from the start', () => {
  const asks = [run({ state: 'Live action' }), run({ state: 'Promoted' }), run({ state: 'Needs input', stateId: 'needs-decision' }), run({ state: 'Asks you', stateId: 'chat-asks' })];
  for (const it of asks) {
    assert.equal(stoppedShort(it), false, it.state);
    assert.equal(lanes(input(it))[0]!.state, 'need', it.state);
    assert.deepEqual(nextMoves(input(it)), [], it.state);
  }
});
