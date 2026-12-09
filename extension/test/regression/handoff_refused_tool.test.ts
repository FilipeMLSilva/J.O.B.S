// Found by the Stage J real-window E2E (J02): `@jobs /handoff po ABC-101 ...` in Dev mode ran the guarded story-check tool, which answered
// "J.O.B.S is in Dev mode and this tool is PO only. Nothing was run." The handoff board took that sentence for the agent's result and filed
// the entry as DONE ("DONE at finished: ... Nothing was run"). A refusal of the E1 guard (kill switch, degraded mode, wrong mode, sidecar
// silent) means nothing ran: the entry is BLOCKED, says why, and the master is not told the work is finished.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeRig } from '../../src/context/testRig';
import { HandoffBoard } from '../../src/handoff/board';
import { runnerFor } from '../../src/handoff/runners';
import { refusalFor } from '../../src/lmtools/core';

async function entryFor(refusal: string, role: 'po-refiner' | 'dev-writer' | 'reviewer' = 'po-refiner') {
  const rig = makeRig();
  const board = new HandoffBoard({ store: rig.store, now: () => rig.clock.t, templates: async () => undefined, transcripts: rig.transcripts, trace: () => undefined, runner: (r) => runnerFor(r, async () => refusal) });
  const goal = role === 'reviewer' ? 'acme/widget-api#12' : 'refine the story';
  const r = await board.start({ role, ticket: 'ABC-101', goal });
  return { r, rig };
}

const sidecar = (stopped: boolean, mode: string) => ({ request: async <T>(m: string) => (m === 'control/status' ? { stopped } : { mode }) as T });

test('a tool the mode lock refused is a BLOCKED handoff, not a finished one', async () => {
  const refusal = (await refusalFor({ mode: 'po' }, { sidecar: sidecar(false, 'dev'), degraded: () => undefined, storagePath: '/s' }))!;
  assert.match(refusal, /this tool is PO only\. Nothing was run/);
  const { r, rig } = await entryFor(refusal);
  assert.equal(r.entry.status, 'blocked');
  assert.match(r.entry.report, /^BLOCKED at "not started": J\.O\.B\.S is in Dev mode and this tool is PO only\. Nothing was run\./);
  assert.ok(!/DONE/.test(r.entry.report));
  assert.ok(!rig.store.get().tickets.some((t) => /delivered/.test(t.stage)));
});

test('the kill switch and a silent sidecar block it too', async () => {
  const stopped = (await refusalFor({ mode: 'any' }, { sidecar: sidecar(true, 'dev'), degraded: () => undefined, storagePath: '/s' }))!;
  assert.equal((await entryFor(stopped, 'dev-writer')).r.entry.status, 'blocked');
  const silent = (await refusalFor({ mode: 'any' }, { sidecar: { request: async () => { throw new Error('closed'); } }, degraded: () => undefined, storagePath: '/s' }))!;
  assert.equal((await entryFor(silent, 'dev-writer')).r.entry.status, 'blocked');
});

test('a tool that really ran is still done', async () => {
  const { r } = await entryFor('Story check: two ambiguities found.');
  assert.equal(r.entry.status, 'done');
  assert.match(r.entry.report, /^DONE at "finished": Story check: two ambiguities found\./);
});

test('a blocked handoff can be run again, and resumes the same entry', async () => {
  const rig = makeRig();
  let answer = 'J.O.B.S is stopped (kill switch). Nothing was run. The person must resume it.';
  const board = new HandoffBoard({ store: rig.store, now: () => rig.clock.t, templates: async () => undefined, transcripts: rig.transcripts, trace: () => undefined, runner: (role) => runnerFor(role, async () => answer) });
  const a = await board.start({ role: 'po-refiner', ticket: 'ABC-101', goal: 'refine' });
  assert.equal(a.entry.status, 'blocked');
  answer = 'Story check: fine.';
  const b = await board.start({ role: 'po-refiner', ticket: 'ABC-101', goal: 'refine' });
  assert.equal(b.how, 'resumed');
  assert.equal(b.entry.id, a.entry.id);
  assert.equal(b.entry.status, 'done');
});
