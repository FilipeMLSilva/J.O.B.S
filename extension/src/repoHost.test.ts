// FX3: each repo's host comes from its checkout's remote (SSH or HTTPS), else jobs.repo's host, else the one signed-in gh host.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refusalFor } from './live/allowList.js';
import { checkoutCandidates, parseRemote, RepoHosts, type RepoHostDeps } from './repoHost.js';
import { repoTargets } from './viewers/prSource.js';

function hosts(remotes: Record<string, string | undefined>, over: Partial<RepoHostDeps> = {}): RepoHosts {
  return new RepoHosts({ candidates: async () => Object.keys(remotes), remote: async (d) => remotes[d], configuredRepo: () => undefined, ghHost: () => undefined, ...over });
}

test('both remote forms give a host and a slug', () => {
  assert.deepEqual(parseRemote('git@ghe.example.test:acme/widget-api.git'), { host: 'ghe.example.test', slug: 'acme/widget-api' });
  assert.deepEqual(parseRemote('https://ghe2.example.test/acme/orders.git\n'), { host: 'ghe2.example.test', slug: 'acme/orders' });
  assert.deepEqual(parseRemote('ssh://git@ghe.example.test:2222/acme/x.git'), { host: 'ghe.example.test', slug: 'acme/x' });
  assert.equal(parseRemote('/home/me/repos/widget'), undefined);
  assert.equal(parseRemote('acme/widget'), undefined);
});

test('a repo takes the host of its own checkout, so two hosts can live side by side', async () => {
  const h = hosts({ '/w/a': 'git@ghe.example.test:acme/widget-api.git', '/w/b': 'https://ghe2.example.test/acme/orders.git', '/w/c': undefined });
  await h.refresh();
  assert.deepEqual(h.resolve('acme/widget-api'), { host: 'ghe.example.test', source: 'checkout' });
  assert.deepEqual(h.resolve('ACME/Orders'), { host: 'ghe2.example.test', source: 'checkout' });
  assert.equal(h.qualify('acme/orders'), 'ghe2.example.test/acme/orders');
  const targets = repoTargets(['acme/widget-api', 'acme/orders'], 'other.example.test', (n) => h.hostFor(n));
  assert.deepEqual(targets.map((t) => t.host), ['ghe.example.test', 'ghe2.example.test']);
  assert.deepEqual(targets.map((t) => t.repoArg), ['ghe.example.test/acme/widget-api', 'ghe2.example.test/acme/orders']);
});

test('fallbacks: a host written in the name, then jobs.repo host, then the one gh host, then github.com', async () => {
  const h = hosts({}, { configuredRepo: () => 'ghe.example.test/acme/main', ghHost: () => 'signed.example.test' });
  await h.refresh();
  assert.deepEqual(h.resolve('other.example.test/acme/x'), { host: 'other.example.test', source: 'name' });
  assert.deepEqual(h.resolve('acme/unknown'), { host: 'ghe.example.test', source: 'jobs.repo' });
  const g = hosts({}, { ghHost: () => 'Signed.Example.Test' });
  assert.deepEqual(g.resolve('acme/unknown'), { host: 'signed.example.test', source: 'gh' });
  assert.deepEqual(hosts({}).resolve('acme/unknown'), { host: 'github.com', source: 'default' });
  assert.equal(hosts({}).resolve('not a repo'), undefined);
});

test('the scan is shared, cached and survives a failing checkout', async () => {
  let calls = 0;
  let now = 0;
  const h = new RepoHosts({
    candidates: async () => ['/a', '/bad'],
    remote: async (d) => {
      calls += 1;
      if (d === '/bad') throw new Error('boom');
      return 'git@ghe.example.test:acme/a.git';
    },
    configuredRepo: () => undefined,
    ghHost: () => undefined,
    now: () => now,
  });
  await Promise.all([h.refresh(), h.refresh()]);
  assert.equal(calls, 2, 'two concurrent refreshes make one scan');
  await h.refresh();
  assert.equal(calls, 2, 'a second refresh inside the ttl does not scan');
  now = 10 * 60_000;
  await h.refresh();
  assert.equal(calls, 4);
  assert.equal(h.hostFor('acme/a'), 'ghe.example.test');
});

test('git processes are capped', async () => {
  let active = 0;
  let peak = 0;
  const dirs = Array.from({ length: 30 }, (_, i) => `/d${i}`);
  const h = new RepoHosts({
    candidates: async () => dirs,
    remote: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 2));
      active -= 1;
      return undefined;
    },
    configuredRepo: () => undefined,
    ghHost: () => undefined,
    concurrency: 4,
  });
  await h.refresh();
  assert.ok(peak <= 4 && peak > 1, `peak ${peak}`);
});

test('checkout candidates: a checkout itself, or the child checkouts of a parent folder (the field layout)', async () => {
  const tree: Record<string, string[]> = { '/parent': ['/parent/a', '/parent/b', '/parent/notes'], '/repo': [] };
  const isRepo = new Set(['/repo', '/parent/a', '/parent/b']);
  const base = { listDirs: async (d: string) => tree[d] ?? [], isCheckout: async (d: string) => isRepo.has(d) };
  assert.deepEqual((await checkoutCandidates({ roots: ['/parent'], ...base })).sort(), ['/parent/a', '/parent/b']);
  assert.deepEqual(await checkoutCandidates({ roots: ['/repo'], extra: ['/x'], ...base }), ['/x', '/repo']);
});

test('the allow-list admits exactly `git remote get-url origin`', () => {
  assert.equal(refusalFor('git', ['remote', 'get-url', 'origin']), undefined);
  assert.match(refusalFor('git', ['remote', 'add', 'origin', 'x']) ?? '', /not on the live-path allow-list/);
  assert.match(refusalFor('git', ['remote', 'set-url', 'origin', 'x']) ?? '', /not on the live-path allow-list/);
  assert.match(refusalFor('git', ['remote', 'get-url', 'upstream']) ?? '', /not on the live-path allow-list/);
});

test('order: a checkout origin beats the jobs.repo host, which beats the signed-in host', async () => {
  const h = hosts({ '/w/a': 'git@ghe.example.test:acme/a.git' }, { configuredRepo: () => 'cfg.example.test/acme/main', ghHost: () => 'signed.example.test' });
  await h.refresh();
  assert.deepEqual(h.resolve('acme/a'), { host: 'ghe.example.test', source: 'checkout' });
  assert.deepEqual(h.resolve('acme/b'), { host: 'cfg.example.test', source: 'jobs.repo' });
});
