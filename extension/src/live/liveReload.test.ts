// The pieces that make a changed setting or credential the value the NEXT call uses (no "Developer: Reload Window").
// Each test changes the source and asserts the new value is used on the next call.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DefaultHost } from '../githubHost.js';
import { RateLimitError } from '../inbox/feedTypes.js';
import type { GhApiPort, GhResponse } from '../inbox/ghApi.js';
import { RefreshController } from '../viewers/refresh.js';
import { buildPrServices } from '../viewers/services.js';
import { MemorySeenStore } from '../viewers/seenStore.js';
import { LiveSettings, type ConfigPort } from './liveSettings.js';
import { settingNow } from './runEngine.js';
import { GhCodingAgent } from './codingAgent.js';
import { GhRepoResolver } from './ticketSource.js';
import type { CommandRunner } from './ports.js';

/** A settings store a test can edit between two calls. */
function store(initial: Record<string, unknown> = {}): { port: ConfigPort; set(key: string, v: unknown): void } {
  const values = new Map<string, unknown>(Object.entries(initial));
  return {
    port: { get: <T>(section: string, key: string): T | undefined => values.get(`${section}.${key}`) as T | undefined },
    set: (key, v) => void values.set(key, v),
  };
}

const noGh: CommandRunner = { run: async () => ({ code: 1, stdout: '', stderr: 'no gh' }) };

test('jobs.repo: GhRepoResolver reads the setting at each call', async () => {
  const s = store({ 'jobs.repo': 'acme/one' });
  const live = new LiveSettings(s.port);
  const resolver = new GhRepoResolver(noGh, undefined, () => live.repo());
  assert.equal(await resolver.resolveRepo(), 'acme/one');
  s.set('jobs.repo', 'acme/two');
  assert.equal(await resolver.resolveRepo(), 'acme/two', 'the next call uses the new value');
  s.set('jobs.repo', '   ');
  await assert.rejects(resolver.resolveRepo(), /could not tell which GitHub repository/, 'blank = unset: gh decides');
});

test('jobs.github.host: the default host follows the setting at once, and reset() drops the detected one', async () => {
  const s = store({ 'jobs.github.host': 'ghe.one.test' });
  const live = new LiveSettings(s.port);
  let detected: string | undefined = 'ghe.detected.test';
  let asked = 0;
  const host = new DefaultHost({ setting: () => live.githubHost(), env: () => undefined, detect: async () => (asked++, detected) });
  assert.equal(await host.resolve(), 'ghe.one.test');
  s.set('jobs.github.host', 'ghe.two.test');
  assert.equal(host.current(), 'ghe.two.test', 'no reload');
  assert.equal(await host.resolve(), 'ghe.two.test');
  // Setting cleared: detection answers, and is remembered for five minutes ...
  s.set('jobs.github.host', '');
  assert.equal(await host.resolve(), 'ghe.detected.test');
  detected = 'ghe.other.test';
  assert.equal(await host.resolve(), 'ghe.detected.test', 'remembered');
  // ... until a change in gh sign-in or settings says it is no longer true.
  host.reset();
  assert.equal(host.current(), undefined);
  assert.equal(await host.resolve(), 'ghe.other.test');
  assert.equal(asked, 2);
});

test('jobs.handoff.chatMode, jobs.agentPollIntervalSeconds, jobs.agentMaxWaitMinutes: read when used', () => {
  const s = store({ 'jobs.handoff.chatMode': 'agent', 'jobs.agentPollIntervalSeconds': 45, 'jobs.agentMaxWaitMinutes': 60 });
  const live = new LiveSettings(s.port);
  assert.equal(live.chatMode(), 'agent');
  s.set('jobs.handoff.chatMode', 'participant');
  assert.equal(live.chatMode(), 'participant');
  assert.equal(settingNow(() => live.agentPollSeconds()), 45);
  s.set('jobs.agentPollIntervalSeconds', 10);
  assert.equal(settingNow(() => live.agentPollSeconds()), 10);
  s.set('jobs.agentMaxWaitMinutes', 0);
  assert.equal(live.agentMaxWaitMinutes(), undefined, 'non-positive = unset (the default applies)');
  assert.equal(settingNow(7), 7, 'a plain number still works');
});

test('the coding agent waits the interval the setting holds NOW', async () => {
  const s = store({ 'jobs.agentPollIntervalSeconds': 1 });
  const live = new LiveSettings(s.port);
  const slept: number[] = [];
  const agent = new GhCodingAgent(noGh, { sleep: async (ms: number) => void slept.push(ms) } as never, { isStopped: async () => false } as never, {
    pollIntervalMs: () => {
      const v = live.agentPollSeconds();
      return v ? v * 1000 : undefined;
    },
    stopCheckEveryMs: 100_000,
  });
  const wait = (agent as unknown as { waitOrStop(): Promise<boolean> }).waitOrStop.bind(agent);
  await wait();
  s.set('jobs.agentPollIntervalSeconds', 3);
  await wait();
  assert.deepEqual(slept, [1000, 3000]);
});

test('jobs.prs.ignore, jobs.tickets.ignore, the Inbox cadence and the project key are read at each call', () => {
  const s = store({ 'jobs.prs.ignore': ['author:dependabot[bot]'], 'jobs.inbox.focusedMinutes': 10, 'jobs.jira.projectKey': ' ABC ' });
  const live = new LiveSettings(s.port);
  assert.deepEqual(live.prsIgnore(), ['author:dependabot[bot]']);
  s.set('jobs.prs.ignore', ['author:renovate[bot]', 7]);
  assert.deepEqual(live.prsIgnore(), ['author:renovate[bot]'], 'a non-string entry is dropped');
  assert.deepEqual(live.ticketsIgnore(), []);
  s.set('jobs.tickets.ignore', ['type:Epic']);
  assert.deepEqual(live.ticketsIgnore(), ['type:Epic']);
  assert.equal(live.feed().focusedMinutes, 10);
  assert.equal(live.feed().projectKey, 'ABC');
  s.set('jobs.inbox.focusedMinutes', 2);
  s.set('jobs.jira.projectKey', 'OPS');
  assert.equal(live.feed().focusedMinutes, 2);
  assert.equal(live.feed().projectKey, 'OPS');
  assert.equal(live.feed().unfocusedMinutes, 30, 'defaults when unset');
});

test('RefreshController.reset() clears the failed state, the wait and the gap, so the next refresh goes out', async () => {
  const clock = { t: 10_000_000 };
  let loads = 0;
  let failWith: Error | undefined = new RateLimitError('HTTP 403: rate limit', 600_000, 403);
  const c = new RefreshController({ name: 'prs', load: async () => (loads++, failWith ? Promise.reject(failWith) : undefined), now: () => clock.t });
  await c.trigger('manual');
  assert.ok(c.state.failed);
  assert.ok((c.state.waitUntil ?? 0) > clock.t, 'a wait is in force');
  await c.trigger('manual');
  assert.equal(loads, 1, 'the backoff beats the click');

  failWith = undefined;
  c.reset();
  assert.equal(c.state.failed, undefined);
  assert.equal(c.state.waitUntil, undefined);
  await c.trigger('focus');
  assert.equal(loads, 2, 'the fix shows on the next refresh (a focus one too: the 60 s gap is gone), not 30 minutes later');
  assert.equal(c.state.failed, undefined);
});

test('PrServices.reset() forgets the identity and the ETag memory of the old account', async () => {
  const calls: string[] = [];
  let users = 0;
  const api: GhApiPort = {
    async get(path, cond): Promise<GhResponse> {
      calls.push(`${path} ${cond?.etag ?? '-'}`);
      if (path === 'user') return { status: 200, headers: {} as Record<string, string>, body: { login: ++users === 1 ? 'alice-dev' : 'bob-dev' } };
      return { status: 200, headers: { etag: 'W/"1"' }, body: [] };
    },
  };
  const services = buildPrServices({
    gh: noGh,
    cwd: undefined,
    sidecar: { request: async () => ({}) as never },
    storagePath: 'unused',
    tickets: { getTicket: async () => { throw new Error('unused'); } },
    repoNames: () => ['acme/widget-api'],
    github: { rest: () => api, listOpenPrs: async () => { throw new Error('HTTP 404: GraphQL not supported'); } } as never,
    confirm: async () => false,
    seen: new MemorySeenStore(),
    trace: () => undefined,
  });
  const first = await services.source.list(services.targets());
  assert.equal(first.listing.me, 'alice-dev');
  calls.length = 0;
  const cached = await services.source.list(services.targets());
  assert.equal(cached.listing.me, 'alice-dev', 'remembered');
  assert.equal(calls.some((c) => c.startsWith('user')), false);
  assert.ok(calls.some((c) => c.includes('W/"1"')), 'the ETag of the first read is sent');

  services.reset();
  calls.length = 0;
  const after = await services.source.list(services.targets());
  assert.equal(after.listing.me, 'bob-dev', 'the new account is asked, not the remembered one');
  assert.equal(calls.some((c) => c.includes('W/"1"')), false, 'no ETag earned by the old account is sent');
});

test('the workspace folder: GhRepoResolver runs `gh repo view` in the folder the window has NOW', async () => {
  let folder: string | undefined = '/work/one';
  const ran: (string | undefined)[] = [];
  const runner: CommandRunner = { run: async (_c, _a, o) => (ran.push(o?.cwd), { code: 0, stdout: `acme/${o?.cwd?.split('/').pop()}\n`, stderr: '' }) };
  const resolver = new GhRepoResolver(runner, () => folder, undefined);
  assert.equal(await resolver.resolveRepo(), 'acme/one');
  folder = '/work/two';
  assert.equal(await resolver.resolveRepo(), 'acme/two');
  assert.deepEqual(ran, ['/work/one', '/work/two']);
});
