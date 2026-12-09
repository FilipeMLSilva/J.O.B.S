// Sample data for the viewers' webview harness (ui/harness.ts) and their tests: invented repos, people and tickets only.

import { deriveRow, type PrFacts } from './prModel.js';
import type { PendingPost } from './prActions.js';
import type { Milestone, PrListing, PrStatus } from './types.js';

const NOW = Date.parse('2026-10-08T12:00:00Z');

function facts(over: Partial<PrFacts> & Pick<PrFacts, 'number' | 'title' | 'author'>): PrFacts {
  return { url: 'https://ghe.example.test/acme/widget-api/pull/1', createdAt: '2026-10-05T12:00:00Z', headSha: 'abcdef1234567', headRef: 'feature/x', draft: false, requested: [], reviews: [], checks: [], commentCount: 0, mergeable: true, mergeableState: 'clean', ...over };
}

export const FIXTURE_NOW = NOW;

export function fixtureListing(opts: { withError?: boolean } = {}): PrListing {
  const api = 'ghe.example.test/acme/widget-api';
  const web = 'ghe.example.test/acme/widget-web';
  const row = (f: PrFacts, repo: string, seen?: Parameters<typeof deriveRow>[3]) => deriveRow(f, repo, 'alice-dev', seen, NOW);
  return {
    me: 'alice-dev',
    fetchedAt: NOW - 120_000,
    groups: [
      {
        repo: api,
        rows: [
          row(facts({ number: 12, title: '[ABC-101] Add a rate limiter <b>', author: 'alice-dev', reviews: [{ user: 'bob-dev', state: 'APPROVED' }], checks: [{ name: 'build', conclusion: 'success' }] }), api, { headSha: 'old', ci: 'pending', reviews: 0, comments: 0, at: 0 }),
          row(facts({ number: 13, title: '[ABC-102] Fix the cache key', author: 'bob-dev', requested: ['alice-dev'], checks: [{ name: 'lint', conclusion: 'failure' }] }), api),
          row(facts({ number: 14, title: 'Refactor the logger', author: 'carol-dev', draft: true, mergeable: false, mergeableState: 'dirty' }), api),
        ],
      },
      { repo: web, rows: [row(facts({ number: 3, title: '[ABC-120] Add the banner', author: 'bob-dev', reviews: [{ user: 'alice-dev', state: 'CHANGES_REQUESTED' }], checks: [{ name: 'build', conclusion: null }] }), web)] },
      ...(opts.withError === false ? [] : [{ repo: 'ghe.example.test/acme/widget-docs', rows: [], error: 'HTTP 404: Not Found' }]),
    ],
  };
}

export const FIXTURE_STATUS: PrStatus = {
  repo: 'ghe.example.test/acme/widget-api',
  number: 13,
  headSha: 'b2b2b2b2b2b2',
  ci: 'failing',
  checks: [
    { name: 'build', conclusion: 'success' },
    { name: 'lint', conclusion: 'failure' },
  ],
  reviews: [{ user: 'bob-dev', state: 'commented' }],
  merge: 'clean',
  blockers: ['failing checks: lint', 'waiting for review from alice-dev'],
};

export const FIXTURE_MILESTONES: Milestone[] = [
  { id: 'fetched', label: 'Fetched', state: 'done' },
  { id: 'diff_read', label: 'New commits read', state: 'done' },
  { id: 'drafted', label: 'Verdict per comment drafted', state: 'done', note: '2 comments checked' },
  { id: 'awaiting_approval', label: 'Waiting for your approval', state: 'running' },
  { id: 'posted', label: 'Posted', state: 'pending' },
];

export const FIXTURE_PENDING: PendingPost = {
  kind: 'recheck-post',
  repo: 'ghe.example.test/acme/widget-api',
  number: 13,
  key: 'ghe.example.test/acme/widget-api#13',
  body: 'Re-check of 2 earlier review comments.',
  decisionId: 'PR:review:ghe.example.test/acme/widget-api#13:abc',
  draftedAt: NOW,
  recheck: {
    summary: 'One fix landed, one did not.',
    body: 'Re-check of 2 earlier review comments.',
    items: [
      { id: 501, author: 'alice-dev', path: 'src/limiter.js', line: 3, quote: 'Use a sliding window, not a fixed one.', verdict: 'addressed', evidence: 'abc1234 rewrote the window logic.' },
      { id: 502, author: 'alice-dev', path: 'src/limiter.js', line: 9, quote: 'Add a test for 429.', verdict: 'not', evidence: 'No later commit touched the tests.' },
    ],
  },
};
