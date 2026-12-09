// The calibration display (C9): Brier score, reliability table, current threshold, and
// "not enough data yet" below the minimum. The numbers come from the sidecar (jobs-rlcd, held-out
// rows); this only renders them, so every figure shown must be one the status carried.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calibrationLines, statusMarkdown } from './format.js';
import type { KindStatus, RlcdStatus } from './ports.js';

const calibrated: KindStatus = {
  kind: 'retry_or_stop',
  labelled: 400,
  state: 'calibrated',
  threshold: 0.962,
  wilson_lower: 0.953,
  accuracy: 0.981,
  covered: 120,
  evaluated: 80,
  brier: 0.0421,
  reliability: [
    { lo: 0.6, hi: 0.7, n: 9, mean_stated: 0.65, accuracy: 0.5556 },
    { lo: 0.9, hi: 1.0, n: 71, mean_stated: 0.973, accuracy: 0.9718 },
  ],
};
const sparse: KindStatus = { kind: 'route_repo', labelled: 12, state: 'not_enough_data', train: 7, calibration: 2, evaluated: 3, needed: 73, brier: null, reliability: [] };
const askAlways: KindStatus = { kind: 'read_ambiguity', labelled: 300, state: 'always_ask', accuracy: 0.9, evaluated: 60, needed: 73, brier: 0.11, reliability: [{ lo: 0.8, hi: 0.9, n: 60, mean_stated: 0.85, accuracy: 0.9 }] };
const status: RlcdStatus = { enabled: true, target: 0.95, minEvaluated: 73, allowList: [], ledgerRows: 712, kinds: [calibrated, sparse, askAlways] };

test('a calibrated kind shows its Brier score, threshold and a reliability table with counts', () => {
  const text = calibrationLines(calibrated, 73).join('\n');
  assert.match(text, /Brier score 0\.042 .* on 80 held-out decisions\. Current threshold: 0\.962\./);
  assert.match(text, /\| Stated \| Decisions \| Mean stated \| Observed right \|/);
  assert.match(text, /\| 0\.6 to 0\.7 \| 9 \| 65\.0% \| 55\.6% \|/);
  assert.match(text, /\| 0\.9 to 1\.0 \| 71 \| 97\.3% \| 97\.2% \|/);
});

test('below the minimum it says "not enough data yet" and shows no score, threshold or table', () => {
  const text = calibrationLines(sparse, 73).join('\n');
  assert.match(text, /not enough data yet \(3 held-out of the 73 needed\)/);
  assert.ok(!/Brier|threshold|\|/.test(text));
});

test('an always-ask kind shows its Brier score and no threshold', () => {
  const text = calibrationLines(askAlways, 73).join('\n');
  assert.match(text, /Brier score 0\.110/);
  assert.match(text, /Current threshold: none/);
});

test('the Local decisions view lists the calibration under every kind', () => {
  const md = statusMarkdown(status);
  assert.ok(md.indexOf('- **retry_or_stop**') < md.indexOf('Brier score 0.042'));
  assert.ok(md.includes('- **route_repo**') && md.includes('Calibration: not enough data yet'));
  assert.equal(md.match(/Brier score/g)?.length, 2);
});
