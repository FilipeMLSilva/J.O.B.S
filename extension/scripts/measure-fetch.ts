// Measures the PRs Viewer listing, old path vs new, for 3 repos x 10 PRs at a fixed latency per call (default 300 ms).
//   node --import tsx scripts/measure-fetch.ts [latencyMs]
// OLD: the 1.5.0 REST listing (list + pulls/N + reviews + check-runs + 2 comment lists per PR), one call at a time, every call costing the latency.
// NEW: J.O.B.S's GitHub client against a loopback API that answers each request after the same latency: one GraphQL call per repo, repos together.
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { GitHubClient } from '../src/github/client.js';
import { CredentialChain } from '../src/github/credentials.js';
import { HttpClient, NodeTransport } from '../src/github/http.js';
import type { GhApiPort, GhResponse } from '../src/inbox/ghApi.js';
import { PrSource } from '../src/viewers/prSource.js';

const LATENCY = Number(process.argv[2] ?? 300);
const REPOS = ['acme/widget-api', 'acme/widget-web', 'acme/widget-docs'];
const PER_REPO = 10;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class SlowRest implements GhApiPort {
  calls = 0;
  async get(path: string): Promise<GhResponse> {
    this.calls++;
    await sleep(LATENCY);
    const ok = (body: unknown): GhResponse => ({ status: 200, headers: {}, body });
    if (path === 'user') return ok({ login: 'alice-dev' });
    let m = /^repos\/([^/]+\/[^/]+)\/pulls\?/.exec(path);
    if (m) return ok(Array.from({ length: PER_REPO }, (_, i) => ({ number: i + 1, title: `PR ${i + 1}`, user: { login: 'bob-dev' }, html_url: 'u', created_at: '2026-10-10T00:00:00Z', head: { sha: `s${i + 1}`, ref: `f${i + 1}` }, draft: false })));
    if (/\/pulls\/\d+$/.test(path)) return ok({ mergeable: true, mergeable_state: 'clean', requested_reviewers: [] });
    if (/\/check-runs/.test(path)) return ok({ check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] });
    return ok([]);
  }
}

const prNode = (n: number) => ({ number: n, title: `PR ${n}`, url: 'u', createdAt: '2026-10-10T00:00:00Z', isDraft: false, headRefName: `f${n}`, headRefOid: `s${n}`, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null, author: { login: 'bob-dev' }, labels: { nodes: [] }, reviewRequests: { nodes: [] }, latestReviews: { nodes: [] }, latestOpinionatedReviews: { nodes: [] }, reviews: { nodes: [] }, comments: { totalCount: 0, nodes: [] }, reviewThreads: { totalCount: 0 }, commits: { nodes: [{ commit: { committedDate: '2026-10-11T00:00:00Z', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } });

async function main(): Promise<void> {
  const targets = REPOS.map((slug) => ({ host: 'ghe.example.test', slug, repoArg: `ghe.example.test/${slug}` }));

  const rest = new SlowRest();
  let t0 = Date.now();
  const old = await new PrSource({ apiFor: () => rest }).list(targets);
  const oldMs = Date.now() - t0;
  const oldRows = old.listing.groups.reduce((n, g) => n + g.rows.length, 0);

  let served = 0;
  const server = http.createServer((req, res) => {
    served++;
    req.resume();
    req.on('end', () =>
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: { viewer: { login: 'alice-dev' }, repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: Array.from({ length: PER_REPO }, (_, i) => prNode(i + 1)) } } } }));
      }, LATENCY),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const gh = new GitHubClient({
    http: new HttpClient({ transport: new NodeTransport({ proxy: { env: {} } }) }),
    credentials: new CredentialChain([{ name: 'env', get: async () => 'tok' }]),
    endpointOverride: () => ({ rest: `${base}/api/v3`, graphql: `${base}/api/graphql` }),
  });
  t0 = Date.now();
  const fresh = await new PrSource({ apiFor: () => rest, github: gh }).list(targets);
  const newMs = Date.now() - t0;
  const newRows = fresh.listing.groups.reduce((n, g) => n + g.rows.length, 0);
  server.closeAllConnections();
  server.close();

  console.log(JSON.stringify({ latencyMsPerCall: LATENCY, repos: REPOS.length, prsPerRepo: PER_REPO, old: { calls: rest.calls, ms: oldMs, rows: oldRows }, new: { calls: served, ms: newMs, rows: newRows }, speedup: Number((oldMs / newMs).toFixed(1)) }, null, 2));
}
void main();
