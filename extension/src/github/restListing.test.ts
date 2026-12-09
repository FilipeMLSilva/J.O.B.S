// GraphQL is the listing; the REST fallback carries the SAME facts. Written, not run (the round's rule: tsc only).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refusalFor } from '../live/allowList.js';
import type { CommandRunner } from '../live/ports.js';
import { mapPrNode } from './client.js';
import { Gh } from './gh.js';
import { RestListing, restNode, type RestPrParts } from './restListing.js';

const ME = 'alice-dev';
const HOST = 'ghe.example.test';
const user = (login: string) => ({ login, type: 'User' });

/** One pull request as REST tells it. */
const parts = (): RestPrParts => ({
  item: { number: 7, node_id: 'PR_7', head: { sha: 'c3c3c3c', ref: 'feature/ABC-7' }, base: { ref: 'main' } },
  detail: {
    number: 7, node_id: 'PR_7', title: '[ABC-7] retries', html_url: `https://${HOST}/acme/widget-api/pull/7`, created_at: '2026-10-10T08:00:00Z', draft: false, body: 'Adds retries. ABC-7',
    user: user('bob-dev'), labels: [{ name: 'bug' }], mergeable: false, mergeable_state: 'dirty',
    requested_reviewers: [user(ME)], requested_teams: [{ name: 'core' }], head: { sha: 'c3c3c3c', ref: 'feature/ABC-7' }, base: { ref: 'main' },
  },
  reviews: [
    { user: user('carol'), state: 'COMMENTED', submitted_at: '2026-10-11T08:00:00Z', commit_id: 'c1' },
    { user: user('dave'), state: 'CHANGES_REQUESTED', submitted_at: '2026-10-12T08:00:00Z', commit_id: 'c1' },
    { user: user(ME), state: 'COMMENTED', submitted_at: '2026-10-13T08:00:00Z', commit_id: 'c1' },
  ],
  issueComments: [{ user: user(ME), created_at: '2026-10-14T08:00:00Z' }, { user: user('bob-dev'), created_at: '2026-10-16T08:00:00Z' }],
  reviewComments: [{ id: 1, user: user('dave') }, { id: 2, user: user('bob-dev'), in_reply_to_id: 1 }],
  commits: [
    { commit: { committer: { date: '2026-10-09T08:00:00Z' } }, parents: [{}] },
    { commit: { committer: { date: '2026-10-15T08:00:00Z' } }, parents: [{}] },
    { commit: { committer: { date: '2026-10-17T08:00:00Z' } }, parents: [{}, {}] }, // a merge of the base: not the author's push
  ],
  checkRuns: [
    { name: 'lint', status: 'completed', conclusion: 'failure', started_at: '2026-10-17T08:01:00Z' },
    { name: 'build', status: 'in_progress', conclusion: null, started_at: '2026-10-17T08:02:00Z' },
  ],
  statuses: [{ context: 'ci/legacy', state: 'success' }],
  required: ['deploy'],
});

/** The same pull request as the GraphQL listing tells it. */
const graphqlNode = () => ({
  id: 'PR_7', number: 7, title: '[ABC-7] retries', url: `https://${HOST}/acme/widget-api/pull/7`, createdAt: '2026-10-10T08:00:00Z', isDraft: false, headRefName: 'feature/ABC-7', headRefOid: 'c3c3c3c', baseRefName: 'main',
  mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', reviewDecision: 'CHANGES_REQUESTED', bodyText: 'Adds retries. ABC-7',
  baseRef: { branchProtectionRule: { requiredStatusCheckContexts: ['deploy'] } },
  author: { login: 'bob-dev' }, labels: { nodes: [{ name: 'bug' }] },
  reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: ME } }, { requestedReviewer: { __typename: 'Team', name: 'core' } }] },
  latestReviews: { nodes: [
    { author: { login: 'carol' }, state: 'COMMENTED', submittedAt: '2026-10-11T08:00:00Z' },
    { author: { login: 'dave' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-12T08:00:00Z' },
    { author: { login: ME }, state: 'COMMENTED', submittedAt: '2026-10-13T08:00:00Z' },
  ] },
  latestOpinionatedReviews: { nodes: [{ author: { login: 'dave' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-12T08:00:00Z', commit: { oid: 'c1' } }] },
  reviews: { nodes: [
    { author: { __typename: 'User', login: 'carol' }, state: 'COMMENTED', submittedAt: '2026-10-11T08:00:00Z' },
    { author: { __typename: 'User', login: 'dave' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-12T08:00:00Z' },
    { author: { __typename: 'User', login: ME }, state: 'COMMENTED', submittedAt: '2026-10-13T08:00:00Z' },
  ] },
  comments: { totalCount: 2, nodes: [{ author: { __typename: 'User', login: ME }, createdAt: '2026-10-14T08:00:00Z' }, { author: { __typename: 'User', login: 'bob-dev' }, createdAt: '2026-10-16T08:00:00Z' }] },
  reviewThreads: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: true }] },
  recentCommits: { nodes: [
    { commit: { committedDate: '2026-10-09T08:00:00Z', parents: { totalCount: 1 } } },
    { commit: { committedDate: '2026-10-15T08:00:00Z', parents: { totalCount: 1 } } },
    { commit: { committedDate: '2026-10-17T08:00:00Z', parents: { totalCount: 2 } } },
  ] },
  commits: { nodes: [{ commit: { committedDate: '2026-10-17T08:00:00Z', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [
    { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-10-17T08:01:00Z' },
    { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: '', startedAt: '2026-10-17T08:02:00Z' },
    { __typename: 'StatusContext', context: 'ci/legacy', state: 'SUCCESS' },
  ] } } } }] },
});

test('17.3 parity: the REST node gives the same pull request as the GraphQL node, fact for fact', () => {
  const viaRest = mapPrNode(restNode(parts()), ME);
  const viaGraphql = mapPrNode(graphqlNode(), ME);
  assert.deepEqual(viaRest, viaGraphql);
  // The facts the cockpit's states read, named, so a change to one of them cannot pass by being dropped from both sides.
  assert.equal(viaRest.checksStarted, true, 'a run in progress and a reported status are started checks');
  assert.equal(viaRest.feedbackAt, '2026-10-14T08:00:00Z');
  assert.equal(viaRest.feedbackBy, ME);
  assert.equal(viaRest.authorRepliedAt, '2026-10-16T08:00:00Z');
  assert.equal(viaRest.lastCommitAt, '2026-10-15T08:00:00Z', 'the merge of the base is not the author\'s push');
  assert.deepEqual(viaRest.labels, ['bug']);
  assert.equal(viaRest.body, 'Adds retries. ABC-7');
  assert.equal(viaRest.mergeState, 'dirty');
  assert.equal(viaRest.mergeable, false);
  assert.equal(viaRest.commentCount, 2 + 1, 'issue comments plus review threads, as GraphQL counts them');
  assert.equal(viaRest.totalThreads, 1);
  assert.deepEqual(viaRest.latestDecisive.map((r) => [r.author, r.state, r.commit]), [['dave', 'CHANGES_REQUESTED', 'c1']]);
  assert.deepEqual(viaRest.viewerReviews.map((r) => r.author), [ME]);
  assert.deepEqual(viaRest.requested, [ME, 'core']);
  assert.ok(viaRest.checks.some((c) => c.name === 'deploy' && c.conclusion === null), 'a required check that never reported is waiting');
});

test('17.3 parity: a pull request with no check started reads checksStarted false on both paths', () => {
  const p = parts();
  p.checkRuns = [{ name: 'build', status: 'queued', conclusion: null, started_at: '' }];
  p.statuses = [];
  const g = graphqlNode();
  g.commits = { nodes: [{ commit: { committedDate: '2026-10-17T08:00:00Z', statusCheckRollup: { state: 'PENDING', contexts: { nodes: [{ __typename: 'CheckRun', name: 'build', status: 'QUEUED', conclusion: '', startedAt: '' }] } } } }] } as never;
  assert.equal(mapPrNode(restNode(p), ME).checksStarted, false);
  assert.deepEqual(mapPrNode(restNode(p), ME), mapPrNode(g, ME));
});

/** A `gh` that has no GraphQL listing on this host (an old Enterprise server) and answers the REST reads from the fixture. */
function oldServer(calls: string[][]): CommandRunner {
  const p = parts();
  const body = (path: string): unknown => {
    if (path === 'user') return { login: ME };
    if (/^repos\/acme\/widget-api\/pulls\?state=open/.test(path)) return [p.item];
    if (/\/pulls\/7$/.test(path)) return p.detail;
    if (/\/pulls\/7\/reviews/.test(path)) return p.reviews;
    if (/\/issues\/7\/comments/.test(path)) return p.issueComments;
    if (/\/pulls\/7\/comments/.test(path)) return p.reviewComments;
    if (/\/pulls\/7\/commits/.test(path)) return p.commits;
    if (/\/check-runs/.test(path)) return { check_runs: p.checkRuns };
    if (/\/commits\/c3c3c3c\/status$/.test(path)) return { statuses: p.statuses };
    if (/\/protection\/required_status_checks$/.test(path)) return { contexts: ['deploy'] };
    return [];
  };
  return {
    run: async (command: string, args: string[]) => {
      calls.push(args);
      if (command === 'git') return { code: 128, stdout: '', stderr: 'fatal: not a git repository' };
      if (args[0] === 'auth') return { code: 0, stdout: `${HOST}\n  ✓ Logged in to ${HOST} account ${ME} (keyring)\n`, stderr: '' };
      if (args[1] === 'graphql') return { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
      return { code: 0, stdout: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(body(args[args.length - 1]!))}`, stderr: '' };
    },
  } as unknown as CommandRunner;
}

test('17.3 the cockpit listing (Gh.listPrs) falls back to REST on a host with no GraphQL and the rows carry the same facts', async () => {
  const calls: string[][] = [];
  const gh = new Gh({ runner: oldServer(calls) });
  const { listing, facts } = await gh.listPrs([`${HOST}/acme/widget-api`]);
  const group = listing.groups[0]!;
  assert.equal(group.error, undefined);
  assert.equal(calls.filter((a) => a[1] === 'graphql').length, 1, 'GraphQL was tried first, once');
  const row = group.rows[0]!;
  assert.equal(row.number, 7);
  assert.equal(row.checksStarted, true);
  assert.equal(row.feedbackAt, '2026-10-14T08:00:00Z');
  assert.equal(row.feedbackBy, ME);
  assert.equal(row.authorRepliedAt, '2026-10-16T08:00:00Z');
  assert.equal(row.lastCommitAt, '2026-10-15T08:00:00Z');
  assert.deepEqual(row.labels, ['bug']);
  assert.equal(row.unresolvedThreads, 0);
  assert.equal(facts.get(`${HOST}/acme/widget-api#7`)!.checksStarted, true);
});

test('17.3 a rate limit on the GraphQL listing is NOT answered by the 8-calls-per-PR REST listing', async () => {
  const calls: string[][] = [];
  const limited = {
    run: async (command: string, args: string[]) => {
      calls.push(args);
      if (command === 'git') return { code: 128, stdout: '', stderr: '' };
      if (args[0] === 'auth') return { code: 0, stdout: `${HOST}\n  ✓ Logged in to ${HOST} account ${ME} (keyring)\n`, stderr: '' };
      return { code: 0, stdout: JSON.stringify({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }), stderr: '' };
    },
  } as unknown as CommandRunner;
  const { listing } = await new Gh({ runner: limited }).listPrs([`${HOST}/acme/widget-api`]);
  assert.ok(listing.groups[0]!.rateLimited, 'reported as a rate limit');
  assert.equal(calls.filter((a) => a[1] !== 'graphql' && a[0] === 'api').length, 0, 'no REST read was made');
});

test('RestListing reads only GET paths of the read-only allow-list shape', async () => {
  const seen: string[] = [];
  const p = parts();
  const api = { get: async (path: string) => (seen.push(path), { status: 200, headers: {}, body: path === 'user' ? { login: ME } : /pulls\?state/.test(path) ? [p.item] : /\/pulls\/7$/.test(path) ? p.detail : [] }) };
  await new RestListing(() => api).listOpenPrs({ host: HOST, slug: 'acme/widget-api' });
  assert.ok(seen.some((x) => /\/commits\/[0-9a-f]{7,40}\/status/.test(x)), 'the fallback read a commit status');
  // Test gaps item 4: the REAL live allow-list (live/allowList.ts `refusalFor`, the regexp behind it), not a copy of the pattern.
  for (const path of seen) assert.equal(refusalFor('gh', ['api', '--hostname', 'github.com', path]), undefined, `the allow-list accepts ${path}`);
  const sha = 'a'.repeat(40);
  for (const ok of [`repos/acme/widget-api/commits/${sha}/status`, `repos/acme/widget-api/commits/${sha}/check-runs?per_page=100`]) assert.equal(refusalFor('gh', ['api', ok]), undefined, ok);
  for (const bad of [`repos/acme/widget-api/commits/${sha}/statuses`, `repos/acme/widget-api/commits/${sha}/status/x`, `repos/acme/widget-api/git/refs`]) assert.notEqual(refusalFor('gh', ['api', bad]), undefined, bad);
  for (const write of [['api', '-X', 'POST', `repos/acme/widget-api/commits/${sha}/status`], ['api', `repos/acme/widget-api/commits/${sha}/status`, '-f', 'state=success']]) assert.notEqual(refusalFor('gh', write), undefined, write.join(' '));
});
