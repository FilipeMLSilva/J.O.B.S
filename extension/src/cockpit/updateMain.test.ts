// Update with main and Resolve the conflicts act on the pull request the CARD showed.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkUpdateClick, conflictsQuestion, parseUpdateRef, STALE_PR, updateRef } from './updateMain.js';

const ROW = { repo: 'ghe.example.test/acme/api', number: 7, headSha: 'a'.repeat(40), headRef: 'feat/x' };

test('S3: the ref a button carries round-trips repo, number and head commit', { timeout: 10_000 }, () => {
  const ref = updateRef(ROW.repo, ROW.number, ROW.headSha);
  assert.deepEqual(parseUpdateRef(ref), { repo: ROW.repo, number: 7, headSha: ROW.headSha });
  assert.equal(parseUpdateRef(undefined), undefined);
  assert.equal(parseUpdateRef('acme/api#7'), undefined, 'a ref without a head commit is not a bound click');
  assert.equal(parseUpdateRef('#7@abc'), undefined);
});

test('S3: a click whose PR is not the one shown, or whose head moved, is refused with the one sentence', { timeout: 10_000 }, () => {
  const good = checkUpdateClick(updateRef(ROW.repo, 7, ROW.headSha), { ...ROW, mine: true });
  assert.equal(good.ok, true);
  const moved = checkUpdateClick(updateRef(ROW.repo, 7, 'b'.repeat(40)), { ...ROW, mine: true });
  assert.deepEqual(moved, { ok: false, message: STALE_PR });
  assert.equal(STALE_PR, 'That pull request changed. Look again.');
  const other = checkUpdateClick(updateRef(ROW.repo, 8, ROW.headSha), { ...ROW, mine: true });
  assert.deepEqual(other, { ok: false, message: STALE_PR });
  assert.deepEqual(checkUpdateClick(undefined, { ...ROW, mine: true }), { ok: false, message: STALE_PR }, 'no ref: refused');
  assert.deepEqual(checkUpdateClick(updateRef(ROW.repo, 7, ROW.headSha), undefined), { ok: false, message: STALE_PR }, 'row gone: refused');
});

test('S5: only my own pull request, and never a protected head branch', { timeout: 10_000 }, () => {
  const ref = updateRef(ROW.repo, 7, ROW.headSha);
  const notMine = checkUpdateClick(ref, { ...ROW, mine: false });
  assert.equal(notMine.ok, false);
  assert.match(!notMine.ok ? notMine.message : '', /own pull request/);
  for (const head of ['main', 'master', 'develop', 'release/1.2']) {
    const r = checkUpdateClick(ref, { ...ROW, headRef: head, mine: true });
    assert.equal(r.ok, false, head);
    assert.match(!r.ok ? r.message : '', /protected/, head);
  }
});

test('S8: the question asked once before an agent is sent says how many files conflict when it is known', { timeout: 10_000 }, () => {
  assert.equal(conflictsQuestion(3), 'Conflicts in 3 files. Send it to the agent?');
  assert.equal(conflictsQuestion(1), 'Conflicts in 1 file. Send it to the agent?');
  assert.equal(conflictsQuestion(undefined), 'Conflicts with the base. Send it to the agent?');
});
