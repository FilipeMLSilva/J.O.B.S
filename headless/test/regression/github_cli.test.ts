// `jobs github whoami | prs | pr --json`: the extension's GitHub client from a terminal, against a loopback API.
import '../../../extension/src/testEnv';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { main } from '../../src/cli';

const requests: { method: string; url: string; auth: string; body: string }[] = [];
let server: http.Server;
let base = '';

const prNode = {
  number: 5,
  title: 'Add retries',
  url: 'https://ghe.example.test/acme/widget-api/pull/5',
  createdAt: '2026-10-10T08:00:00Z',
  isDraft: false,
  headRefName: 'feature/ABC-5',
  headRefOid: 'abc1234',
  baseRefName: 'main',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: null,
  author: { login: 'bob-dev' },
  labels: { nodes: [] },
  reviewRequests: { nodes: [] },
  latestReviews: { nodes: [] },
  latestOpinionatedReviews: { nodes: [] },
  reviews: { nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  reviewThreads: { totalCount: 0 },
  commits: { nodes: [{ commit: { committedDate: '2026-10-11T08:00:00Z', statusCheckRollup: null } }] },
};

before(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '', auth: String(req.headers.authorization ?? ''), body: Buffer.concat(chunks).toString() });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/v3/user') return void res.end(JSON.stringify({ login: 'alice-dev' }));
      if (req.url === '/api/graphql') return void res.end(JSON.stringify({ data: { viewer: { login: 'alice-dev' }, repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [prNode] } } } }));
      if (req.url === '/api/v3/repos/acme/widget-api/pulls/5') return void res.end(JSON.stringify({ title: 'Add retries', head: { sha: 'abc1234', ref: 'feature/ABC-5' }, base: { ref: 'main' }, user: { login: 'bob-dev' }, html_url: 'u', state: 'open', mergeable: true, mergeable_state: 'clean', requested_reviewers: [] }));
      if (req.url?.startsWith('/api/v3/repos/acme/widget-api/pulls/5/reviews')) return void res.end('[]');
      if (req.url?.startsWith('/api/v3/repos/acme/widget-api/commits/abc1234/check-runs')) return void res.end(JSON.stringify({ check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] }));
      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'Not Found' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

async function run(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  let out = '';
  const code = await main(args, { ...process.env, JOBS_GITHUB_API_URL: base, JOBS_GITHUB_TOKEN: 'cli-token', JOBS_REPO: '', ...extraEnv }, {}, (s) => (out += s));
  return { code, out };
}

test('whoami --json names the user, the host and where the credential came from (never the token)', async () => {
  const r = await run(['github', 'whoami', '--host', 'ghe.example.test', '--json']);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out) as { login: string; host: string; credential: string };
  assert.deepEqual({ login: j.login, host: j.host, credential: j.credential }, { login: 'alice-dev', host: 'ghe.example.test', credential: 'env' });
  assert.doesNotMatch(r.out, /cli-token/);
  assert.equal(requests.at(-1)!.auth, 'Bearer cli-token');
});

test('prs --json: ONE GraphQL call for the repo, rows with their queue state', async () => {
  requests.length = 0;
  const r = await run(['github', 'prs', '--repo', 'acme/widget-api', '--host', 'ghe.example.test', '--json']);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out) as { me: string; groups: { repo: string; rows: { number: number; state: { label: string } }[] }[] };
  assert.equal(j.me, 'alice-dev');
  assert.equal(j.groups[0]!.repo, 'ghe.example.test/acme/widget-api');
  assert.equal(j.groups[0]!.rows[0]!.number, 5);
  assert.equal(j.groups[0]!.rows[0]!.state.label, 'Needs review', 'someone else\'s PR with no review from me');
  assert.equal(requests.length, 1, 'no per-PR call');
  assert.equal(requests[0]!.url, '/api/graphql');
});

test('pr --json: the PR facts and the live status', async () => {
  const r = await run(['github', 'pr', '--repo', 'acme/widget-api', '--pr', '5', '--host', 'ghe.example.test', '--json']);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out) as { pull: { title: string }; status: { ci: string; merge: string } };
  assert.equal(j.pull.title, 'Add retries');
  assert.deepEqual({ ci: j.status.ci, merge: j.status.merge }, { ci: 'passing', merge: 'clean' });
});

test('errors are one JSON object with exit 1: no repository, no number, an unknown command, a missing credential', async () => {
  const none = await run(['github', 'prs', '--json']);
  assert.equal(none.code, 1);
  assert.match((JSON.parse(none.out) as { error: string }).error, /No repository/);
  const nonum = await run(['github', 'pr', '--repo', 'acme/widget-api', '--json']);
  assert.equal(nonum.code, 1);
  assert.match((JSON.parse(nonum.out) as { error: string }).error, /--pr/);
  const unknown = await run(['github', 'nope', '--json']);
  assert.equal(unknown.code, 1);
  const noToken = await run(['github', 'whoami', '--host', 'ghe.example.test', '--json'], { JOBS_GITHUB_TOKEN: '', PATH: '' });
  assert.equal(noToken.code, 1);
  assert.match((JSON.parse(noToken.out) as { error: string }).error, /No GitHub credential/);
});

test('FX7: a bare repo takes the host of its checkout origin (workspace folder = a parent of checkouts), with no --host', async () => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-gh-host-'));
  try {
    const repo = path.join(parent, 'widget-api');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', 'git@ghe.example.test:acme/widget-api.git'], { cwd: repo });
    requests.length = 0;
    const r = await run(['github', 'prs', '--repo', 'acme/widget-api', '--json'], { JOBS_HEADLESS_WORKSPACEROOT: parent, JOBS_HEADLESS_STORAGEPATH: parent });
    assert.equal(r.code, 0, r.out);
    const j = JSON.parse(r.out) as { groups: { repo: string }[] };
    assert.equal(j.groups[0]!.repo, 'ghe.example.test/acme/widget-api');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
