// The deterministic cost-benefit proposer. Hand-worked cases: what it proposes from the same features RLCD learns from.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { disputeFeatures, proposeVerdict, DISPUTE_VERDICTS, type DisputeFeatures } from './disputeProposer.js';

const f = (o: Partial<DisputeFeatures>): DisputeFeatures => ({ severity: 'minor', reach: 0, testFails: false, fixSize: 'small', rounds: 1, citesCriterion: false, ...o });

// [name, features, expected verdict]
const TABLE: [string, DisputeFeatures, 'fix_now' | 'follow_up' | 'disregard'][] = [
  ['blocking + a failing test', f({ severity: 'blocking', testFails: true }), 'fix_now'],
  ['blocking + cites a criterion', f({ severity: 'blocking', citesCriterion: true }), 'fix_now'],
  ['blocking + failing test, even with a large fix and many rounds', f({ severity: 'blocking', testFails: true, fixSize: 'large', rounds: 5 }), 'fix_now'],
  ['minor + large fix + many rounds', f({ severity: 'minor', fixSize: 'large', rounds: 4, reach: 2 }), 'follow_up'],
  ['minor + large fix + exactly 3 rounds (the line is 3)', f({ severity: 'minor', fixSize: 'large', rounds: 3, reach: 1 }), 'follow_up'],
  ['minor + large fix + 2 rounds is not yet many, so it is not a follow-up', f({ severity: 'minor', fixSize: 'large', rounds: 2, reach: 1 }), 'disregard'],
  ['no evidence at all', f({ severity: 'blocking' }), 'disregard'],
  ['no evidence at all, minor', f({}), 'disregard'],
  ['blocking with call-graph reach but no failing test and no criterion', f({ severity: 'blocking', reach: 3 }), 'fix_now'],
  ['minor with a failing test is real but not blocking', f({ severity: 'minor', testFails: true }), 'follow_up'],
  ['minor with reach only', f({ severity: 'minor', reach: 2 }), 'disregard'],
];

for (const [name, feats, want] of TABLE) {
  test(`M2: ${name} -> ${want}`, { timeout: 10_000 }, () => {
    const p = proposeVerdict(feats);
    assert.equal(p.verdict, want);
    assert.ok(p.reason.length > 0);
    // every option is scored (RLCD needs a confidence on each), the pick highest, in the fixed option order
    assert.deepEqual(p.options.map((o) => o.label), [...DISPUTE_VERDICTS]);
    const top = [...p.options].sort((a, b) => b.confidence - a.confidence)[0]!;
    assert.equal(top.label, want);
  });
}

test('M2: features are read from the finding and the case by code, never from prose a model wrote', { timeout: 10_000 }, () => {
  const feats = disputeFeatures(
    { key: 'ABC-1', finding: { severity: 'blocking', file: 'src/a.ts', line: 3, problem: 'Acceptance criterion 2 is not met: no retry', fix: 'one line' }, answer: 'x', cited: [], criteria: ['It retries once'], rounds: 4, reach: 2, testFails: true },
  );
  assert.deepEqual(feats, { severity: 'blocking', reach: 2, testFails: true, fixSize: 'small', rounds: 4, citesCriterion: true });
  const big = disputeFeatures({ key: 'ABC-1', finding: { severity: 'minor', problem: 'p', fix: Array.from({ length: 9 }, (_, i) => `step ${i}`).join('\n') }, answer: 'x', cited: [], criteria: [] });
  assert.equal(big.fixSize, 'large');
  assert.equal(big.citesCriterion, false);
  assert.equal(big.reach, 0);
});
