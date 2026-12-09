// Tech debt T9: ad-hoc chat names ("Ad-Hoc #n") over a memento fake.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdHocNames, ADHOC_COUNTER_KEY, ADHOC_NAMES_KEY, adhocTitle, RESERVED_MS } from './adhocNames.js';
import type { Memento } from './switch.js';

function memento(initial: Record<string, unknown> = {}): Memento & { data: Record<string, unknown> } {
  const data = { ...initial };
  return { data, get: <T>(k: string) => data[k] as T | undefined, update: (k, v) => void (data[k] = v) };
}
/** A memento whose writes never land (the real one is not awaited): the process floor must still keep the counter monotonic. */
function lossy(): Memento {
  return { get: () => undefined, update: () => undefined };
}

test('T9 names are Ad-Hoc #1, #2 ... and the same chat key keeps its name', () => {
  const n = new AdHocNames(memento());
  assert.equal(adhocTitle(4), 'Ad-Hoc #4');
  assert.equal(n.nameFor('chat-a'), 'Ad-Hoc #1');
  assert.equal(n.nameFor('chat-b'), 'Ad-Hoc #2');
  assert.equal(n.nameFor('chat-a'), 'Ad-Hoc #1');
  assert.equal(n.nameFor('chat-c'), 'Ad-Hoc #3');
});

test('T9 the counter never goes back: dropping the names map, or a new instance on the same memento, continues the count', () => {
  const m = memento();
  const n = new AdHocNames(m);
  n.nameFor('a');
  n.nameFor('b');
  delete m.data[ADHOC_NAMES_KEY];
  assert.equal(n.nameFor('c'), 'Ad-Hoc #3', 'a number is not reused after its name was forgotten');
  const later = new AdHocNames(m);
  assert.equal(later.nameFor('d'), 'Ad-Hoc #4');
  assert.equal(new AdHocNames(m).nameFor('d'), 'Ad-Hoc #4', 'a known key is remembered across instances');
  assert.equal(m.data[ADHOC_COUNTER_KEY], 4);
});

test('T9 the counter is NOT derived from the size of the names map', () => {
  const m = memento({ [ADHOC_COUNTER_KEY]: 7, [ADHOC_NAMES_KEY]: {} });
  assert.equal(new AdHocNames(m).nameFor('x'), 'Ad-Hoc #8');
});

test('T9 a memento whose writes never land still never hands out the same number twice', () => {
  const n = new AdHocNames(lossy());
  assert.deepEqual([n.nameFor('a'), n.nameFor('b'), n.nameFor('c')], ['Ad-Hoc #1', 'Ad-Hoc #2', 'Ad-Hoc #3']);
});

test('T9 reserveNext twice inside the window returns the same name; the next new chat consumes it, the one after takes a fresh number', () => {
  const clock = { now: 1000 };
  const n = new AdHocNames(memento(), () => clock.now);
  const a = n.reserveNext();
  clock.now += 1000;
  assert.equal(n.reserveNext(), a);
  assert.equal(a, 'Ad-Hoc #1');
  assert.equal(n.nameFor('first-turn-chat'), 'Ad-Hoc #1', 'the new chat takes the reserved name');
  assert.equal(n.nameFor('another'), 'Ad-Hoc #2', 'a reservation is consumed once');
});

test('T9 after RESERVED_MS the reservation lapses: a fresh number is taken, by reserveNext and by nameFor', () => {
  const clock = { now: 1000 };
  const n = new AdHocNames(memento(), () => clock.now);
  assert.equal(n.reserveNext(), 'Ad-Hoc #1');
  clock.now += RESERVED_MS - 1;
  assert.equal(n.reserveNext(), 'Ad-Hoc #1', 'just inside');
  clock.now += 1;
  assert.equal(n.reserveNext(), 'Ad-Hoc #2', 'a lapsed reservation is replaced');
  clock.now += RESERVED_MS;
  assert.equal(n.nameFor('late-chat'), 'Ad-Hoc #3', 'a chat that starts after the window does not get the stale reserved name');
});

test('T9 a reservation does not rename a chat that already has a name', () => {
  const n = new AdHocNames(memento());
  n.nameFor('old');
  n.reserveNext();
  assert.equal(n.nameFor('old'), 'Ad-Hoc #1');
  assert.equal(n.nameFor('new'), 'Ad-Hoc #2', 'the reservation was still waiting for a NEW chat');
});

test('T9 a corrupt memento value starts at 1 and does not throw', () => {
  for (const bad of ['x', -3, 2.5, null, {}, 0]) {
    const m = memento({ [ADHOC_COUNTER_KEY]: bad, [ADHOC_NAMES_KEY]: 'garbage' });
    assert.equal(new AdHocNames(m).nameFor('a'), 'Ad-Hoc #1', String(bad));
  }
});
