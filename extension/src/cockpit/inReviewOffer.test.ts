//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inProgressCandidates, inReviewCandidates, type OfferRow } from './inReviewOffer.js';

const row = (over: Partial<OfferRow> = {}): OfferRow => ({ repo: 'ghe.example.test/acme/api', number: 7, title: '[ABC-1] - Retry the cache', headRef: 'feature/ABC-1-retry', headSha: 'h1', author: 'me-gh', draft: false, ci: 'passing', ...over });
const tickets = [
  { key: 'ABC-1', status: 'In Progress', assignee: 'Me Person' },
  { key: 'ABC-2', status: 'In Review', assignee: 'Me Person' },
  { key: 'ABC-3', status: 'In Progress', assignee: 'Someone Else' },
];
const o = (asked = new Set<string>()) => ({ me: 'ME-GH', boardMe: 'me person', tickets, asked });

test('my ready PR of my ticket still In Progress is a candidate, once per head commit', () => {
  const out = inReviewCandidates([row()], o());
  assert.deepEqual(out.map((c) => [c.key, c.mark]), [['ABC-1', 'ghe.example.test/acme/api#7@h1']]);
  assert.deepEqual(inReviewCandidates([row()], o(new Set(['ghe.example.test/acme/api#7@h1']))), [], 'asked already for this head');
  assert.equal(inReviewCandidates([row({ headSha: 'h2' })], o(new Set(['ghe.example.test/acme/api#7@h1']))).length, 1, 'a new commit asks again');
});

test('not a candidate until it is ready for review: a draft, pipelines running or failed or unknown, a Wiz finding, a change request, conflicts', () => {
  for (const over of [{ draft: true }, { ci: 'pending' as const }, { ci: 'failing' as const }, { ci: undefined }, { failingChecks: ['wiz-scan'] }, { blockedBy: ['wiz-app[bot]'] }, { review: 'changes_requested' as const }, { merge: 'conflicts' as const }]) {
    assert.deepEqual(inReviewCandidates([row(over)], o()), [], JSON.stringify(over));
  }
  assert.equal(inReviewCandidates([row({ ci: 'none' })], o()).length, 1, 'no pipelines at all count as green');
});

test('not a candidate: a draft, someone else\'s PR, a ticket already in review, a ticket not mine or not on the board, no key, no identity', () => {
  assert.deepEqual(inReviewCandidates([row({ draft: true })], o()), []);
  assert.deepEqual(inReviewCandidates([row({ author: 'carol' })], o()), []);
  assert.deepEqual(inReviewCandidates([row({ title: '[ABC-2] x', headRef: 'feature/ABC-2' })], o()), []);
  assert.deepEqual(inReviewCandidates([row({ title: '[ABC-3] x', headRef: 'feature/ABC-3' })], o()), []);
  assert.deepEqual(inReviewCandidates([row({ title: '[ABC-9] x', headRef: 'feature/ABC-9' })], o()), []);
  assert.deepEqual(inReviewCandidates([row({ title: 'Refactor', headRef: 'carol/logger' })], o()), []);
  assert.deepEqual(inReviewCandidates([row()], { ...o(), boardMe: undefined }), []);
});

test('"Move to In Progress" candidates: my not-started tickets with a branch whose latest commit is mine; once per ticket', () => {
  const tickets = [
    { key: 'ABC-1', status: 'To Do', assignee: 'Ada' },
    { key: 'ABC-2', status: 'In Progress', assignee: 'Ada' },
    { key: 'ABC-3', status: 'Open', assignee: 'Bob' },
    { key: 'ABC-4', status: 'Open', assignee: 'Ada' },
    { key: 'ABC-5', status: 'New', assignee: 'ada' },
    { key: 'ABC-6', status: 'Open', assignee: 'Ada' },
  ];
  const branches: Record<string, { branch: string; ahead: number; author?: string; authorEmail?: string }[]> = {
    'ABC-1': [{ branch: 'feature/ABC-1-x', ahead: 2, author: 'ada-gh' }],
    'ABC-2': [{ branch: 'feature/ABC-2-x', ahead: 2, author: 'ada-gh' }],
    'ABC-3': [{ branch: 'feature/ABC-3-x', ahead: 2, author: 'ada-gh' }],
    'ABC-4': [{ branch: 'feature/ABC-4-x', ahead: 3, author: 'carol' }],
    'ABC-5': [{ branch: 'feature/ABC-5-x', ahead: 1, author: 'A. L.', authorEmail: ['ada', 'example.test'].join('@') }],
    'ABC-6': [{ branch: 'feature/ABC-6-x', ahead: 0, author: 'ada-gh' }],
  };
  const isMe = (w: string | undefined) => w === 'ada-gh' || w === ['ada', 'example.test'].join('@');
  const got = inProgressCandidates(tickets, { boardMe: 'Ada', branches: (k) => branches[k] ?? [], isMe, asked: new Set(['ABC-1']) });
  assert.deepEqual(got, [{ key: 'ABC-5', branch: 'feature/ABC-5-x' }], 'ABC-1 was asked; ABC-2 started; ABC-3 not mine; ABC-4 not my commits; ABC-6 no commits');
  assert.deepEqual(inProgressCandidates(tickets, { branches: () => [], isMe, asked: new Set() }), [], 'the board does not know me: nothing');
});
