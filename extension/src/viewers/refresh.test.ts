// The Refresh button (controller, flows, conditional reads) and the shared header of both viewers. Invented data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeGhApi } from '../inbox/feedFakes.js';
import { RateLimitError } from '../inbox/feedTypes.js';
import type { ResilienceEvent } from '../resilience/report.js';
import { conditionalApi } from './conditional.js';
import { RefreshController, refreshLine, refreshPrs, refreshTickets, prsFailure, plainCause, briefFailure } from './refresh.js';
import type { PrListing } from './types.js';

function controller(over: Partial<ConstructorParameters<typeof RefreshController>[0]> = {}) {
  const clock = { t: 1_000_000 };
  const events: ResilienceEvent[] = [];
  const c = new RefreshController({ name: 'prs', load: async () => undefined, now: () => clock.t, report: (e) => events.push(e), ...over });
  return { c, clock, events };
}

test('the controller: busy while it runs, last updated when it ends, and a double click is one fetch', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const { c, clock } = controller({ load: async () => { calls++; await gate; } });
  const a = c.trigger();
  const b = c.trigger();
  assert.strictEqual(a, b, 'the second click joins the first');
  assert.equal(c.state.busy, true);
  clock.t += 5000;
  release();
  const done = await a;
  assert.equal(calls, 1);
  assert.equal(done.busy, false);
  assert.equal(done.lastUpdated, 1_005_000);
  await c.trigger();
  assert.equal(calls, 2, 'a click after it finished fetches again');
});

test('the controller: a failure is a failure, is reported once per failure, and the next success clears it', async () => {
  let fail = true;
  const { c, events, clock } = controller({ load: async () => { if (fail) throw new Error('gh could not reach ghe.example.test'); } });
  const s = await c.trigger();
  assert.equal(s.failed, 'gh could not reach ghe.example.test');
  assert.equal(s.lastUpdated, undefined, 'a failed refresh does not move last updated');
  assert.equal(events.length, 1);
  assert.deepEqual([events[0]!.kind, events[0]!.outcome, events[0]!.stage, events[0]!.subject], ['inbox_poll_backoff', 'gave-up', 'viewer-refresh', 'prs']);
  assert.match(refreshLine(s, clock.t).text, /^Refresh failed: gh could not reach/);
  assert.equal(refreshLine(s, clock.t).tone, 'fail');
  fail = false;
  clock.t += 1000;
  const ok = await c.trigger();
  assert.equal(ok.failed, undefined);
  assert.equal(ok.lastUpdated, clock.t);
  assert.equal(events.length, 1);
});

test('the controller: a reporting sink that throws never breaks the refresh', async () => {
  const { c } = controller({ load: async () => { throw new Error('x'); }, report: () => { throw new Error('sink down'); } });
  const s = await c.trigger();
  assert.equal(s.failed, 'x');
  assert.equal(s.busy, false);
});

test('the controller: a backoff in force means no fetch at all and says until when; a RateLimitError starts one', async () => {
  let held: number | undefined = 1_000_000 + 90_000;
  let calls = 0;
  const { c, clock, events } = controller({ load: async () => { calls++; }, backoffUntil: () => held });
  const waiting = await c.trigger();
  assert.equal(calls, 0);
  assert.equal(waiting.waitUntil, 1_090_000);
  assert.match(refreshLine(waiting, clock.t).text, /asked us to wait: next refresh possible at /);
  clock.t = 1_100_000;
  held = undefined;
  await c.trigger();
  assert.equal(calls, 1, 'the backoff is over');

  const limited = controller({ load: async () => { throw new RateLimitError('HTTP 429: slow down', 120_000, 429); } });
  const s = await limited.c.trigger();
  assert.equal(s.waitUntil, 1_000_000 + 120_000, 'the Retry-After is honoured');
  assert.equal(limited.events[0]!.stage, 'rate-limit');
  assert.equal(limited.events[0]!.outcome, 'fell-back');
  const again = await limited.c.trigger();
  assert.equal(limited.c.fetches, 1, 'the second click made no request');
  assert.equal(again.waitUntil, 1_120_000);
  assert.equal(events.length, 0);
});

test('the controller: a fetch that ends in a wait did not read anything, so "last updated" stays', async () => {
  let held: number | undefined;
  const { c, clock } = controller({ load: async () => { held = clock.t + 60_000; }, backoffUntil: () => held });
  c.markUpdated(500);
  const s = await c.trigger();
  assert.equal(s.lastUpdated, 500);
  assert.equal(s.waitUntil, 1_060_000);
  assert.equal(s.failed, undefined);
});

test('flow: the PRs refresh reads the listing at once, does not wait for the feed, throws on a repo that could not be read, and treats a listing rate limit as one', async () => {
  const listing = (over: Partial<PrListing['groups'][number]> = {}): PrListing => ({ me: 'a', fetchedAt: 1, groups: [{ repo: 'acme/widget-api', rows: [], ...over }] });
  let lists = 0;
  const list = (l: PrListing) => async () => (lists++, l);
  // The feed never answers: the refresh still finishes (it does not wait for the feed or the Jira board poll).
  await refreshPrs({ feed: { refreshOnDemand: () => new Promise(() => undefined) }, list: list(listing()) });
  assert.equal(lists, 1);
  // A feed that fails or says "wait" is the Inbox's business, not this refresh's.
  await refreshPrs({ feed: { refreshOnDemand: async () => { throw new Error('feed down'); } }, list: list(listing()) });
  await refreshPrs({ feed: { refreshOnDemand: async () => ({ backoffUntil: 5 }) }, list: list(listing()) });
  await refreshPrs({ list: list(listing()) });
  assert.equal(lists, 4);
  await assert.rejects(refreshPrs({ list: list(listing({ error: 'HTTP 500: boom' })) }), /Could not read acme\/widget-api: GitHub had a server error$/);
  await assert.rejects(
    refreshPrs({ list: list(listing({ error: 'HTTP 429: slow', rateLimited: { retryAfterMs: 30_000 } })) }),
    (err: Error & { retryAfterMs?: number }) => err.name === 'RateLimitError' && err.retryAfterMs === 30_000,
  );
  await assert.rejects(refreshTickets({ board: async () => { throw new Error('Jira did not answer'); } }), /Jira did not answer/);
});

test('flow: the feed poll starts alongside the listing, before it finishes', async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const done = refreshPrs({
    feed: { refreshOnDemand: async () => (order.push('feed started'), { backoffUntil: undefined }) },
    list: async () => {
      order.push('list started');
      await gate;
      order.push('list done');
      return { me: 'a', fetchedAt: 1, groups: [] };
    },
  });
  await Promise.resolve();
  assert.ok(order.includes('feed started') && order.includes('list started') && !order.includes('list done'), 'both started, the listing not done');
  release();
  await done;
  assert.equal(order.at(-1), 'list done');
});

test('conditional reads: the second read sends the ETag, a 304 hands back the remembered body, and counts as free', async () => {
  const gh = new FakeGhApi();
  let tag = 'v1';
  gh.etagged('repos/a/b/pulls?state=open', () => [{ number: 1 }], () => tag);
  const api = conditionalApi(gh);
  const first = await api.get('repos/a/b/pulls?state=open');
  assert.equal(first.status, 200);
  const second = await api.get('repos/a/b/pulls?state=open');
  assert.deepEqual(second.body, [{ number: 1 }], 'a 304 does not empty the page');
  assert.equal(gh.calls[1]!.cond.etag, 'v1');
  assert.deepEqual(api.stats, { notModified: 1, fetched: 1 });
  tag = 'v2';
  const third = await api.get('repos/a/b/pulls?state=open');
  assert.equal(third.status, 200, 'a changed ETag is a fresh read');
  assert.deepEqual(api.stats, { notModified: 1, fetched: 2 });
});

test('conditional reads: a 304 for a path never read is asked again without the condition', async () => {
  const gh = new FakeGhApi();
  gh.on('x', (cond) => (cond.etag ? { status: 304, headers: {} as Record<string, string>, body: undefined } : { status: 200, headers: { etag: "t" }, body: { ok: true } }));
  const api = conditionalApi(gh);
  assert.deepEqual((await api.get('x', { etag: 'stale' })).body, { ok: true });
});

test('A failed PR refresh is one short line: how many repos and the common reason, never the list of every repo', async () => {
  const repos = Array.from({ length: 14 }, (_, i) => `acme/repo-${i}`);
  const down = 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: getaddrinfo ENOTFOUND\nmore detail\nand more';
  const groups = repos.map((repo, i) => ({ repo, rows: [], ...(i < 12 ? { error: down } : {}) }));
  await assert.rejects(refreshPrs({ list: async () => ({ me: 'a', fetchedAt: 1, groups }) }), (err: Error) => {
    assert.equal(err.message, 'Could not read 12 of 14 repositories: GitHub could not be reached (network or VPN?)');
    return true;
  });
  assert.equal(prsFailure([{ repo: 'a/b', error: 'HTTP 401: Bad credentials' }, { repo: 'a/c', error: 'HTTP 401' }], 2), 'Could not read any repository: GitHub sign-in has expired: sign in again');
  assert.equal(plainCause('HTTP 422: something odd happened'), 'HTTP 422: something odd happened');
  assert.equal(plainCause('No access to a/b with this account: check the token\'s scopes or SSO'), 'No access to a/b with this account: check the token\'s scopes or SSO', 'a message already in plain words is kept');
  assert.equal(briefFailure(`first line ${'x'.repeat(300)}\nsecond`).length, 160);
});

test('The live status reads how far behind its base the branch is and names it as a blocker', async () => {
  const { buildStatus, readBehindBy } = await import('./prSource.js');
  const st = buildStatus('acme/widget-api', 7, 'abc', [], [{ user: 'bob', state: 'approved' }], true, 'clean', [], false, 2);
  assert.equal(st.behindBy, 2);
  assert.ok(st.blockers.includes('the branch is 2 commits behind its base'));
  const asked: string[] = [];
  assert.equal(await readBehindBy({ get: async (p: string) => (asked.push(p), { body: { behind_by: 4 } }) } as never, 'acme/widget-api', 'release/1.2', 'abc'), 4);
  assert.equal(asked[0], 'repos/acme/widget-api/compare/release%2F1.2...abc');
  assert.equal(await readBehindBy({ get: async () => { throw new Error('HTTP 404'); } } as never, 'acme/widget-api', 'main', 'abc'), undefined, 'a failed read is "not known", never a blocker');
});
