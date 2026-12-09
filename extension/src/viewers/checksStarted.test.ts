// The `checksStarted` fact. The GraphQL read already holds the check runs and their status; "no check started within 30 minutes of
// the push" needs one fact on the PR row, and the queue then moves a stuck pipeline from Watching to Needs you.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapPrNode } from '../github/client.js';
import { deriveRow } from './prModel.js';
import { factsOfOpenPr } from './prSource.js';

const NOW = Date.parse('2026-10-20T12:00:00Z');
const MIN = 60_000;
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

const node = (contexts: unknown[], committedDate: string) => ({
  number: 7,
  title: 'ABC-7 add cache',
  url: 'https://x/7',
  createdAt: '2026-10-19T12:00:00Z',
  isDraft: false,
  headRefName: 'feature/ABC-7',
  headRefOid: 'a'.repeat(40),
  baseRefName: 'main',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: '',
  author: { login: 'alice-dev' },
  commits: { nodes: [{ commit: { committedDate, statusCheckRollup: { state: 'PENDING', contexts: { nodes: contexts } } } }] },
});

const queued = { __typename: 'CheckRun', name: 'build', status: 'QUEUED', conclusion: null, startedAt: '2026-10-20T11:00:00Z' };
const running = { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: null, startedAt: '2026-10-20T11:00:00Z' };
const done = { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-10-20T11:00:00Z' };
const legacy = { __typename: 'StatusContext', context: 'ci/legacy', state: 'PENDING' };

test('The GraphQL read says whether any check has started (a queued run has not; a running, finished or status-context one has)', () => {
  const started = (contexts: unknown[]) => mapPrNode(node(contexts, ago(40 * MIN)), 'alice-dev').checksStarted;
  assert.equal(started([queued]), false, 'only a queued run');
  assert.equal(started([]), false, 'nothing reported at all');
  assert.equal(started([queued, running]), true);
  assert.equal(started([done]), true);
  assert.equal(started([legacy]), true, 'a status context was reported by a CI system');
});

test('End to end, "no check started within 30 min of the push" moves my pending PR to Needs you; a started check stays Watching', () => {
  const row = (contexts: unknown[], pushedAgo: number) => deriveRow(factsOfOpenPr(mapPrNode(node(contexts, ago(pushedAgo)), 'alice-dev')), 'ghe.example.test/acme/widget-api', 'alice-dev', undefined, NOW);
  const stuck = row([queued], 31 * MIN);
  assert.equal(stuck.ci, 'pending');
  assert.equal(stuck.state?.label, 'Pipelines not progressing');
  assert.equal(stuck.state?.group, 'needs-you');
  assert.match(stuck.state?.reason ?? '', /no check has started/);
  assert.equal(row([queued], 29 * MIN).state?.label, 'Pipelines Running', 'inside the 30 minutes');
  assert.equal(row([running], 31 * MIN).state?.label, 'Pipelines Running', 'a check started');
});
