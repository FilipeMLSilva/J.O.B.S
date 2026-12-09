import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeability } from '../queue/states.js';
import type { PrRow } from '../viewers/types.js';
import { withBehindOf } from './behind.js';

const pr = { repo: 'o/r', number: 1, ci: 'passing', review: 'approved', merge: 'clean', draft: false, mergeStatus: 'clean', mergeable: true } as unknown as PrRow;

test('B-26: an unmeasured or failed "behind main" read marks the row unknown and Merge is off; a measured 0 keeps Merge on', () => {
  const unknown = withBehindOf(pr, undefined);
  assert.equal(unknown.behindUnknown, true);
  assert.equal(withBehindOf(pr, {}).behindUnknown, true, 'a status read that carried no count');
  assert.equal(mergeability(unknown).ok, false, 'fail closed');
  const known = withBehindOf(pr, { behindBy: 0 });
  assert.equal(known.behindUnknown, undefined);
  assert.equal(known.behindBy, 0);
  assert.equal(mergeability(known).ok, true);
});
