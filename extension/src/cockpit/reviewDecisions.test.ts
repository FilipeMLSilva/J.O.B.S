//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countsOf, draftsToRestore, readStoredDrafts, reviewDecisionOf, staleReviewDecisions } from './reviewDecisions.js';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrListing, PrRow } from '../viewers/types.js';

const REPO = ['ghe.example.test', 'acme', 'api'].join('/');
const OTHER = ['ghe.example.test', 'acme', 'web'].join('/');
const dec = (n: number, hash: string, raisedAt: number, repo = REPO) => ({ id: `ABC-1:review:${repo}#${n}:${hash}`, raisedAt });
const row = (n: number, extra: Partial<PrRow> = {}, repo = REPO): PrRow => ({ key: `${repo}#${n}`, repo, number: n, title: `[ABC-1] - x`, author: 'other', url: '', ageDays: 1, headSha: 'h', headRef: 'feature/ABC-1', draft: false, ci: 'passing', failingChecks: [], review: 'none', pendingReviewers: [], merge: 'unknown', mine: false, reviewRequested: true, needsAttention: false, attention: [], changed: [], ...extra }) as PrRow;
const listing = (groups: PrListing['groups']): PrListing => ({ me: 'me', fetchedAt: 0, groups });

test('a review-post decision names its pull request; any other decision is not one', () => {
  assert.deepEqual(reviewDecisionOf(dec(7, 'abc', 5)), { id: `ABC-1:review:${REPO}#7:abc`, repo: REPO, number: 7, raisedAt: 5 });
  assert.equal(reviewDecisionOf({ id: 'ABC-1:gate:plan', raisedAt: 1 }), undefined);
});

test('drafted again: the older decision of the same pull request is stale, the newest is kept', () => {
  const out = staleReviewDecisions([dec(7, 'a', 10), dec(7, 'b', 20), dec(8, 'c', 10)], undefined);
  assert.deepEqual(out.map((o) => o.id), [`ABC-1:review:${REPO}#7:a`]);
  assert.match(out[0]!.why, /drafted again/);
});

test('my review since the draft, or the pull request closed in a repository that was read: stale; an unread repository decides nothing', () => {
  const l = listing([
    { repo: REPO, rows: [row(7, { myActivityAt: new Date(50).toISOString() }), row(9, { myActivityAt: new Date(5).toISOString() })] },
    { repo: OTHER, rows: [], error: 'HTTP 502' },
  ]);
  const out = staleReviewDecisions([dec(7, 'a', 10), dec(8, 'b', 10), dec(9, 'c', 10), dec(3, 'd', 10, OTHER)], l);
  assert.deepEqual(
    out.map((o) => [o.id.split(':').pop(), o.why]),
    [
      ['a', 'your review is on the pull request since this draft'],
      ['b', 'the pull request is no longer open'],
    ],
  );
});

test('the decision a draft in memory posts from is never stale', () => {
  const out = staleReviewDecisions([dec(7, 'a', 10), dec(7, 'b', 20)], undefined, new Set([`ABC-1:review:${REPO}#7:a`]));
  assert.deepEqual(out, []);
});

test('After a reload the newest pending, unposted draft of each pull request is held again; one held already is left', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-drafts-'));
  try {
    mkdirSync(join(dir, 'review-drafts'));
    const file = (n: string, o: Record<string, unknown>) => writeFileSync(join(dir, 'review-drafts', `${n}.json`), JSON.stringify(o));
    const id = (n: number, h: string) => `ABC-1:review:${REPO}#${n}:${h}`;
    file('a', { decisionId: id(7, 'a'), repo: REPO, number: 7, key: 'ABC-1', body: 'old', createdAt: 1, posted: false });
    file('b', { decisionId: id(7, 'b'), repo: REPO, number: 7, key: 'ABC-1', body: 'new', createdAt: 2, posted: false });
    file('c', { decisionId: id(8, 'c'), repo: REPO, number: 8, key: 'ABC-1', body: 'posted', createdAt: 3, posted: true });
    file('d', { decisionId: id(9, 'd'), repo: REPO, number: 9, key: 'ABC-1', body: 'held', createdAt: 4, posted: false });
    writeFileSync(join(dir, 'review-drafts', 'broken.json'), '{');
    const stored = readStoredDrafts(dir);
    assert.equal(stored.length, 4);
    const pending = [{ id: id(7, 'a'), raisedAt: 10 }, { id: id(7, 'b'), raisedAt: 20 }, { id: id(8, 'c'), raisedAt: 30 }, { id: id(9, 'd'), raisedAt: 40 }, { id: 'ABC-1:gate:plan', raisedAt: 50 }];
    const out = draftsToRestore(pending, stored, (_r, n) => n === 9);
    assert.deepEqual(out.map((d) => d.body), ['new']);
    assert.deepEqual(readStoredDrafts(join(dir, 'missing')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('The criteria counts are read back from a drafted review, so J.O.B.S\'s proposal survives a reload', () => {
  assert.deepEqual(countsOf('## Review\n\n4 criteria checked against the diff: 1 met, 2 not met, 1 unclear.\n'), { met: 1, unmet: 2, unclear: 1 });
  assert.equal(countsOf('free text'), undefined);
});
