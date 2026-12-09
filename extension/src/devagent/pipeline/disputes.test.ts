// The dispute chain: RLCD, then the Planner, then the person; the order is fixed; a resolver that decides is respected; the stubs go to the person.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDisputeChain, DISPUTE_ORDER, type DisputeCase, type DisputeResolver } from './disputes.js';

const c: DisputeCase = { key: 'ABC-1', finding: { severity: 'blocking', file: 'src/a.ts', line: 3, problem: 'p', fix: 'f' }, answer: 'already guarded at src/a.ts:2', cited: ['src/a.ts:2'], criteria: [] };
const spy = (id: 'rlcd' | 'planner', decision: 'writer' | 'reviewer' | 'undecided', log: string[]): DisputeResolver => ({ id, decide: async () => (log.push(id), { decision, reason: `${id} said ${decision}` }) });

test('M4: the order is fixed: RLCD, then the Planner', { timeout: 10_000 }, async () => {
  assert.deepEqual([...DISPUTE_ORDER], ['rlcd', 'planner']);
  const log: string[] = [];
  // handed over in the "wrong" order: the chain still asks RLCD first
  const out = await createDisputeChain({ planner: spy('planner', 'undecided', log), rlcd: spy('rlcd', 'undecided', log) })(c);
  assert.deepEqual(log, ['rlcd', 'planner']);
  assert.deepEqual(out, { decision: 'person', tried: ['rlcd', 'planner'] });
});

test('M4: the B5a stubs are empty: a dispute goes to the person (Needs you)', { timeout: 10_000 }, async () => {
  assert.deepEqual(await createDisputeChain()(c), { decision: 'person', tried: ['rlcd', 'planner'] });
});

test('M4: a resolver that DECIDES is respected, and the later ones are not asked', { timeout: 10_000 }, async () => {
  const log: string[] = [];
  const rl = await createDisputeChain({ rlcd: spy('rlcd', 'writer', log), planner: spy('planner', 'reviewer', log) })(c);
  assert.deepEqual([rl.decision, log], ['writer', ['rlcd']]);
  const log2: string[] = [];
  const pl = await createDisputeChain({ rlcd: spy('rlcd', 'undecided', log2), planner: spy('planner', 'reviewer', log2) })(c);
  assert.ok(pl.decision === 'reviewer' && pl.by === 'planner' && /planner said reviewer/.test(pl.reason ?? ''));
  assert.deepEqual(log2, ['rlcd', 'planner']);
});

test('M4: a resolver that throws is undecided, the dispute is not lost', { timeout: 10_000 }, async () => {
  const boom: DisputeResolver = { id: 'rlcd', decide: async () => { throw new Error('down'); } };
  assert.equal((await createDisputeChain({ rlcd: boom })(c)).decision, 'person');
});
