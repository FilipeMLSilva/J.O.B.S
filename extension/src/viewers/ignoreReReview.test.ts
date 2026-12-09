// "Ignore re-review": a PR you approved got new commits and your approval still stands on GitHub. It is kept as approved
// (Reviewed, or Ready to merge) until the next push. A dismissed approval needs a real re-review. Nothing is written to GitHub.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue, classifyPr, type PrInput } from '../queue/states.js';
import { buildFocus } from '../cockpit/focus.js';
import { groupByTicket } from '../cockpit/model.js';
import { fromConfirm } from './approvals.js';
import { PrActions } from './prActions.js';
import { myApprovalStands } from './prModel.js';
import { factsOfOpenPr, type PrSource } from './prSource.js';
import { MemoryReReviewIgnores, MemorySeenStore } from './seenStore.js';
import type { PrListing, PrRow } from './types.js';
import type { OpenPr } from '../github/types.js';

const NOW = Date.parse('2026-10-22T12:00:00Z');
const ME = 'alice-dev';
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();
const HOUR = 3_600_000;

const pr = (over: Partial<PrInput> = {}): PrInput => ({
  repo: 'ghe.example.test/acme/api',
  number: 1,
  title: '[ABC-1] Bump the runtime',
  author: 'bob-dev',
  createdAt: iso(24 * HOUR),
  draft: false,
  ci: 'passing',
  review: 'approved',
  merge: 'blocked',
  myActivityAt: iso(3 * HOUR),
  lastCommitAt: iso(HOUR),
  myApproved: true,
  ...over,
});

test('the re-review of a PR you approved is let through only while your approval stands', () => {
  assert.equal(classifyPr(pr(), { now: NOW, me: ME }).id, 're-review', 'not ignored: Re-review');
  const kept = classifyPr(pr({ reReviewIgnored: true }), { now: NOW, me: ME });
  assert.equal(kept.id, 'reviewed');
  assert.equal(kept.reason, 'you approved it and let the new commits through');
  assert.equal(classifyPr(pr({ reReviewIgnored: true, merge: 'clean', mergeStatus: 'clean', mergeable: true }), { now: NOW, me: ME }).id, 'ready-to-merge', 'mergeable: Ready to merge');
  assert.equal(classifyPr(pr({ reReviewIgnored: true, myApproved: false }), { now: NOW, me: ME }).id, 're-review', 'approval dismissed: a real re-review');
});

test('only a Re-review PR whose approval stands offers "Ignore re-review"; a ticket group offers it for its approved PRs', () => {
  const items = buildQueue({
    now: NOW,
    me: { github: ME },
    prs: [pr(), pr({ number: 2, myApproved: false }), pr({ number: 3, repo: 'ghe.example.test/acme/web' }), pr({ number: 4, myActivityAt: undefined, myApproved: undefined })],
  }).items;
  const by = (n: number) => items.find((i) => i.ref.number === n)!;
  assert.equal(by(1).keepsApproval, true);
  assert.equal(by(2).keepsApproval, undefined, 'dismissed: no button');
  assert.equal(by(4).stateId, 'needs-review');
  assert.equal(by(4).keepsApproval, undefined);
  const decision = buildFocus({ item: by(1), now: NOW }).decision!;
  assert.deepEqual(decision.buttons.map((b) => b.id), ['pr-review', 'pr-ignore-rereview']);
  assert.ok(!buildFocus({ item: by(2), now: NOW }).decision!.buttons.some((b) => b.id === 'pr-ignore-rereview'));

  const keys = Object.fromEntries(items.filter((i) => i.kind === 'pr').map((i) => [i.id, 'ABC-1']));
  const g = groupByTicket(items, keys).find((i) => i.kind === 'prgroup')!;
  const act = buildFocus({ item: g, now: NOW }).decision!.buttons.find((a) => a.id === 'group-ignore-rereview')!;
  assert.equal(act.label, 'Ignore 2 re-reviews, keep approved');
});

test("your approval stands only when it is your latest decisive review (a dismissal or a change request after it ends it)", () => {
  const r = (user: string, state: string) => ({ user, state });
  assert.equal(myApprovalStands([r(ME, 'APPROVED')], ME), true);
  assert.equal(myApprovalStands([r(ME, 'CHANGES_REQUESTED'), r(ME, 'approved'), r(ME, 'COMMENTED')], ME), true, 'a comment decides nothing');
  assert.equal(myApprovalStands([r(ME, 'APPROVED'), r(ME, 'DISMISSED')], ME), false);
  assert.equal(myApprovalStands([r(ME, 'APPROVED'), r(ME, 'CHANGES_REQUESTED')], ME), false);
  assert.equal(myApprovalStands([r('carol', 'APPROVED')], ME), false, "someone else's approval is not yours");
  const open = (states: string[]): OpenPr =>
    ({
      number: 1, title: 't', url: 'u', author: 'bob-dev', createdAt: iso(HOUR), isDraft: false, headRefName: 'h', headSha: 'a1', baseRefName: 'main', labels: [], mergeable: true, mergeState: 'blocked',
      reviewDecision: '', latestReviews: [], latestDecisive: [], requested: [], lastCommitAt: iso(HOUR), checkState: '', checks: [], viewerComments: [],
      viewerReviews: states.map((state, n) => ({ author: ME, state, submittedAt: iso((10 - n) * HOUR) })), commentCount: 0, totalThreads: 0, unresolvedThreads: 0,
    }) as unknown as OpenPr;
  assert.equal(factsOfOpenPr(open(['APPROVED'])).myApproved, true);
  assert.equal(factsOfOpenPr(open(['APPROVED', 'DISMISSED'])).myApproved, false, 'GitHub dismissed it on the push');
});

const KEY = 'ghe.example.test/acme/api#1';
const row = (over: Partial<PrRow> = {}): PrRow => ({
  key: KEY, repo: 'ghe.example.test/acme/api', number: 1, title: '[ABC-1] Bump', author: 'bob-dev', url: 'u', ageDays: 1, headSha: 'sha-1', headRef: 'h', draft: false,
  ci: 'passing', failingChecks: [], review: 'approved', pendingReviewers: [], merge: 'blocked', mine: false, reviewRequested: true, needsAttention: false, attention: [], changed: [],
  myActivityAt: iso(3 * HOUR), lastCommitAt: iso(HOUR), myApproved: true, ...over,
});
const listing = (r: PrRow): PrListing => ({ me: ME, fetchedAt: NOW, groups: [{ repo: r.repo, rows: [r] }] });
const actions = (ignores: MemoryReReviewIgnores, next?: PrListing) =>
  new PrActions({
    source: { list: async () => ({ listing: next!, facts: new Map() }) } as unknown as PrSource,
    targets: () => [],
    drafter: { draft: async () => ({ kind: 'awaiting_approval', decisionId: 'd', body: 'x' }), stage: async () => ({ kind: 'error', message: 'n/a' }), post: async () => ({ posted: true }) },
    approvals: fromConfirm({ confirm: async () => true }),
    seen: new MemorySeenStore(),
    ignores,
    trace: () => undefined,
    now: () => NOW,
  });

test('"Ignore re-review" keeps the PR approved until the next push, writes nothing to GitHub, and is remembered', async () => {
  const store = new MemoryReReviewIgnores();
  const a = actions(store);
  a.restore(listing(row()));
  const out = a.ignoreReReview('ghe.example.test/acme/api', 1);
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(store.load(), { [KEY]: 'sha-1' });
  const kept = a.listing!.groups[0]!.rows[0]!;
  assert.equal(kept.reReviewIgnored, true);
  assert.equal(kept.state!.id, 'reviewed');

  // Remembered: the next window's cached listing shows it kept.
  const b = actions(store);
  b.restore(listing(row()));
  assert.equal(b.listing!.groups[0]!.rows[0]!.state?.id, 'reviewed');

  // The next push: Re-review again, and the stale entry is forgotten.
  const c = actions(store, listing(row({ headSha: 'sha-2', lastCommitAt: iso(HOUR / 2) })));
  const fresh = await c.list();
  assert.notEqual(fresh.groups[0]!.rows[0]!.reReviewIgnored, true);
  assert.deepEqual(store.load(), {});
});

test('"Ignore re-review" refuses a dismissed approval and a PR with nothing new', () => {
  const a = actions(new MemoryReReviewIgnores());
  a.restore(listing(row({ myApproved: false })));
  assert.match(a.ignoreReReview('ghe.example.test/acme/api', 1).message, /no longer stands.*real re-review/);
  const b = actions(new MemoryReReviewIgnores());
  b.restore(listing(row({ lastCommitAt: iso(5 * HOUR) })));
  assert.match(b.ignoreReReview('ghe.example.test/acme/api', 1).message, /no new commits/);
});
