// FX7: the listing through `gh api graphql` returns exactly what the in-process client returns for the same fixture
// (merge state, reviews, checks, comments, and review threads beyond the first 100).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refusalFor } from '../live/allowList.js';
import type { CommandRunner } from '../live/ports.js';
import { CredentialChain } from './credentials.js';
import { GitHubClient } from './client.js';
import { GhGraphqlPort } from './ghGraphql.js';
import { HttpClient, type HttpRequest, type HttpResponse, type HttpTransport } from './http.js';
import { OPEN_PRS_QUERY, REVIEW_THREADS_QUERY } from './queries.js';

const HOST = 'ghe.example.test';
const first = { totalCount: 230, pageInfo: { hasNextPage: true, endCursor: 't1' }, nodes: Array.from({ length: 100 }, (_v, i) => ({ isResolved: i % 2 === 0 })) };
const node = (n: number, threads: unknown) => ({
  id: `PR_${n}`, number: n, title: `PR ${n}`, url: `https://${HOST}/acme/widget-api/pull/${n}`, createdAt: '2026-10-10T08:00:00Z', isDraft: n % 2 === 0, headRefName: `feature/ABC-${n}`, headRefOid: `sha${n}`, baseRefName: 'main',
  mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', reviewDecision: 'CHANGES_REQUESTED', author: { login: 'bob-dev' }, labels: { nodes: [{ name: 'bug' }] },
  reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'alice-dev' } }, { requestedReviewer: { __typename: 'Team', name: 'core' } }] },
  latestReviews: { nodes: [{ author: { login: 'carol' }, state: 'COMMENTED', submittedAt: '2026-10-11T08:00:00Z' }] },
  latestOpinionatedReviews: { nodes: [{ author: { login: 'dave' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-12T08:00:00Z' }] },
  reviews: { nodes: [{ author: { login: 'alice-dev' }, state: 'COMMENTED', submittedAt: '2026-10-13T08:00:00Z' }] },
  comments: { totalCount: 3, nodes: [{ author: { login: 'alice-dev' }, createdAt: '2026-10-14T08:00:00Z' }] },
  reviewThreads: threads,
  commits: { nodes: [{ commit: { committedDate: '2026-10-15T08:00:00Z', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'StatusContext', context: 'ci/legacy', state: 'SUCCESS' }] } } } }] },
});

/** The GitHub side, as one function of (query, variables) so both transports ask the same server. */
function server(query: string, vars: Record<string, string | null | undefined>): unknown {
  if (query === OPEN_PRS_QUERY) {
    const nodes = vars.after === 'p2' ? [node(9, { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: false }] })] : [node(7, first), node(8, { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] })];
    return { data: { viewer: { login: 'alice-dev' }, repository: { pullRequests: { pageInfo: { hasNextPage: vars.after !== 'p2', endCursor: vars.after === 'p2' ? null : 'p2' }, nodes } } } };
  }
  assert.equal(query, REVIEW_THREADS_QUERY);
  if (vars.after === 't1') return { data: { node: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: 't2' }, nodes: Array.from({ length: 100 }, () => ({ isResolved: false })) } } } };
  return { data: { node: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: Array.from({ length: 30 }, (_v, i) => ({ isResolved: i < 10 })) } } } };
}

const viaClient = (): GitHubClient => {
  const transport: HttpTransport = {
    send: async (req: HttpRequest): Promise<HttpResponse> => {
      const b = JSON.parse(req.body!) as { query: string; variables: Record<string, string | null> };
      return { status: 200, text: JSON.stringify(server(b.query, b.variables)), headers: { 'content-type': 'application/json' } };
    },
  };
  return new GitHubClient({ http: new HttpClient({ transport, sleep: async () => undefined }), credentials: new CredentialChain([{ name: 'env', get: async () => 'tok' }]) });
};

function ghRunner(calls: string[][]): CommandRunner {
  return {
    run: async (_c: string, args: string[]) => {
      calls.push(args);
      assert.equal(refusalFor('gh', args), undefined, `allowed: ${args.slice(0, 4).join(' ')}`);
      const vars: Record<string, string> = {};
      for (let i = 0; i < args.length; i++) if (args[i] === '-F') {
        const [k, ...v] = args[i + 1]!.split('=');
        vars[k!] = v.join('=');
      }
      return { code: 0, stdout: JSON.stringify(server(args[5]!.slice('query='.length), vars)), stderr: '' };
    },
  } as unknown as CommandRunner;
}

test('the same fixture gives the same PR rows through the in-process client and through gh', async () => {
  const calls: string[][] = [];
  const repo = { host: HOST, slug: 'acme/widget-api' };
  const a = await viaClient().listOpenPrs(repo);
  const b = await new GhGraphqlPort(ghRunner(calls), undefined).listOpenPrs(repo);
  assert.deepEqual(b, a);
  assert.deepEqual(b.prs.map((p) => p.number), [7, 8, 9], 'paged');
  assert.equal(b.prs[0]!.unresolvedThreads, 50 + 100 + 20, 'threads beyond the first 100 are counted');
  assert.equal(b.prs[0]!.mergeState, 'dirty');
  // 2 listing pages + 2 thread pages, every one through the allow-list
  assert.equal(calls.length, 4);
});

test('a thread page that cannot be read stops the paging without failing the listing', async () => {
  const runner = ghRunner([]);
  const broken: CommandRunner = { run: async (c: string, args: string[], o?: { cwd?: string }) => (args[5]!.includes('node(id:$id)') ? { code: 1, stdout: '', stderr: 'boom' } : runner.run(c, args, o)) } as unknown as CommandRunner;
  const out = await new GhGraphqlPort(broken, undefined).listOpenPrs({ host: HOST, slug: 'acme/widget-api' });
  assert.equal(out.prs[0]!.unresolvedThreads, 50);
});

test('allow-list: the threads query passes only in its exact shape', () => {
  const ok = ['api', 'graphql', '--hostname', HOST, '-f', `query=${REVIEW_THREADS_QUERY}`, '-F', 'id=PR_kwDOabc123'];
  assert.equal(refusalFor('gh', ok), undefined);
  assert.equal(refusalFor('gh', [...ok, '-F', 'after=Y3Vyc29y']), undefined);
  assert.match(refusalFor('gh', [...ok, '-F', 'after=@x']) ?? '', /graphql/);
  assert.match(refusalFor('gh', ok.map((a) => (a.startsWith('id=') ? 'id=@file' : a))) ?? '', /graphql/);
  assert.match(refusalFor('gh', ok.map((a) => (a.startsWith('query=') ? `query=${REVIEW_THREADS_QUERY}\nmutation M{x}` : a))) ?? '', /graphql/);
});
