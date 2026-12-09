// FX4/FX5: the PR listing is one GraphQL call per repo, run side by side with a cap, in the order of the repos, shown repo by repo,
// fetched once per page open; and a ticket card never waits for it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapLimit } from '../concurrency.js';
import type { GitHubPort, OpenPr } from '../github/types.js';
import type { GhApiPort } from '../inbox/ghApi.js';
import { fromConfirm } from './approvals.js';
import { PrActions } from './prActions.js';
import { PrSource, repoTargets } from './prSource.js';
import { MemorySeenStore } from './seenStore.js';
import type { TicketCard } from './ticketActions.js';

const pr = (n: number): OpenPr => ({
  number: n, title: `t${n}`, url: `https://x/${n}`, author: 'ann', createdAt: '2026-10-01T00:00:00Z', isDraft: false, headRefName: `b${n}`, headSha: `sha${n}`, baseRefName: 'main', labels: [],
  mergeable: true, mergeState: 'clean', reviewDecision: '', latestReviews: [], latestDecisive: [], requested: [], lastCommitAt: '', checkState: '', checks: [], viewerComments: [], viewerReviews: [], commentCount: 0, unresolvedThreads: 0, totalThreads: 0,
});

class FakeGraphql implements GitHubPort {
  calls: string[] = [];
  active = 0;
  peak = 0;
  constructor(private readonly delayMs: (slug: string) => number = () => 3) {}
  async whoami(): Promise<string> {
    return 'me';
  }
  async listOpenPrs(repo: { host: string; slug: string }): Promise<{ viewer: string; prs: OpenPr[] }> {
    this.calls.push(`${repo.host}/${repo.slug}`);
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    await new Promise((r) => setTimeout(r, this.delayMs(repo.slug)));
    this.active -= 1;
    return { viewer: 'me', prs: [pr(1)] };
  }
}

const noRest = {
  get: async () => {
    throw new Error('REST must not be used when GraphQL works');
  },
} as unknown as GhApiPort;
const names = (n: number): string[] => Array.from({ length: n }, (_, i) => `ghe.example.test/acme/r${i}`);

test('N repos give N GraphQL calls, never more than the cap at once, and the order of the repos is kept', async () => {
  // later repos answer FIRST, so an order that follows completion would be reversed
  const gh = new FakeGraphql((slug) => 30 - Number(slug.slice(6)) * 2);
  const source = new PrSource({ apiFor: () => noRest, github: gh });
  const { listing } = await source.list(repoTargets(names(14)));
  assert.equal(gh.calls.length, 14);
  assert.ok(gh.peak <= 8, `peak ${gh.peak}`);
  assert.ok(gh.peak > 1, 'they do run side by side');
  assert.deepEqual(listing.groups.map((g) => g.repo), names(14));
  assert.ok(listing.groups.every((g) => g.host === 'ghe.example.test'));
});

test('the cap is the one asked for', async () => {
  const gh = new FakeGraphql();
  await new PrSource({ apiFor: () => noRest, github: gh, concurrency: 2 }).list(repoTargets(names(9)));
  assert.equal(gh.peak, 2);
});

test('mapLimit keeps the order and survives a limit larger than the list', async () => {
  const out = await mapLimit([3, 1, 2], 10, async (n) => {
    await new Promise((r) => setTimeout(r, n * 3));
    return n * 10;
  });
  assert.deepEqual(out, [30, 10, 20]);
  assert.deepEqual(await mapLimit([], 8, async () => 1), []);
});

test('each call is timed in the trace', async () => {
  const lines: string[] = [];
  await new PrSource({ apiFor: () => noRest, github: new FakeGraphql(), trace: (l) => lines.push(l) }).list(repoTargets(names(2)));
  assert.equal(lines.filter((l) => /^\[jobs-prs\] ghe\.example\.test\/acme\/r\d read in \d+ ms \(1 PRs, graphql\)$/.test(l)).length, 2);
  assert.ok(lines.some((l) => /2 repos listed in \d+ ms \(cap 8\)/.test(l)));
});

function actionsFor(gh: FakeGraphql, n: number, slow?: (slug: string) => number): PrActions {
  void slow;
  return new PrActions({
    source: new PrSource({ apiFor: () => noRest, github: gh }),
    targets: () => repoTargets(names(n)),
    drafter: { draft: async () => ({ kind: 'error', message: 'n/a' }), stage: async () => ({ kind: 'error', message: 'n/a' }), post: async () => ({ posted: false, message: 'n/a' }) } as never,
    approvals: fromConfirm({ confirm: async () => true }),
    seen: new MemorySeenStore(),
    trace: () => undefined,
  });
}

test('a listing already being read is joined, not read again (the page open, a focus refresh and a ticket card)', async () => {
  const gh = new FakeGraphql();
  const actions = actionsFor(gh, 5);
  const [a, b, c] = await Promise.all([actions.list(), actions.list(), actions.list()]);
  assert.equal(gh.calls.length, 5, 'one fetch, not three');
  assert.equal(a, b);
  assert.equal(b, c);
  await actions.list();
  assert.equal(gh.calls.length, 10, 'a later, separate list reads again');
});

test('the listing reports progress repo by repo, in the order of the repos', async () => {
  const gh = new FakeGraphql((slug) => (slug === 'acme/r0' ? 40 : 2));
  const actions = actionsFor(gh, 3);
  const seen: string[][] = [];
  await actions.list(() => seen.push((actions.listing?.groups ?? []).map((g) => g.repo)));
  assert.equal(seen.length, 3);
  // r1 and r2 finish before r0: the page shows only what is read, in target order
  assert.deepEqual(seen[0], [names(3)[1]]);
  assert.deepEqual(seen[2], names(3));
});

const card = (): TicketCard => ({ key: 'ABC-1', summary: 's', status: 'To Do', assignee: null, kind: 'todo', note: '', actions: [], linkedPrs: [] }) as unknown as TicketCard;
