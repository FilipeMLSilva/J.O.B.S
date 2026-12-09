import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JiraPacer } from './pacer.js';

function rig() {
  let t = 0;
  const starts: [string, number][] = [];
  const pacer = new JiraPacer({ gapMs: () => 10_000, now: () => t, sleep: async (ms) => void (t += ms) });
  return { pacer, starts, at: () => t, mark: (k: string) => starts.push([k, t]) };
}

test('A mass action goes one ticket per turn, 10 s apart; every ticket reads queued until its turn', async () => {
  const r = rig();
  const seen: string[][] = [];
  r.pacer.onChange(() => seen.push(r.pacer.queued()));
  const out = await r.pacer.all(['abc-1', 'ABC-2', 'ABC-3'], (k) => k, async (k) => {
    r.mark(k.toUpperCase());
    if (k === 'ABC-2') throw new Error('Jira said no');
    return { ok: true };
  });
  assert.deepEqual(r.starts, [['ABC-1', 0], ['ABC-2', 10_000], ['ABC-3', 20_000]]);
  assert.deepEqual(out, [{ ok: true }, { ok: false, reason: 'Jira said no' }, { ok: true }], 'a failure is its own, the rest go on');
  assert.deepEqual(seen[2], ['ABC-1', 'ABC-2', 'ABC-3'], 'all three queued at once');
  assert.deepEqual(r.pacer.queued(), []);
});

test('Two mass actions share the one pacer (Dev and PO): the second waits for the first, still 10 s apart; a queue of its own marks its tickets', async () => {
  const r = rig();
  r.pacer.mark(['PO-1', 'PO-2']);
  assert.ok(r.pacer.isQueued('po-1'));
  const a = r.pacer.run('DEV-1', async () => r.mark('DEV-1'));
  r.pacer.unmark('PO-1');
  const b = r.pacer.run('PO-1', async () => r.mark('PO-1'));
  await Promise.all([a, b]);
  assert.deepEqual(r.starts, [['DEV-1', 0], ['PO-1', 10_000]]);
  assert.deepEqual(r.pacer.queued(), ['PO-2']);
  r.pacer.unmark('PO-2');
  assert.deepEqual(r.pacer.queued(), []);
});
