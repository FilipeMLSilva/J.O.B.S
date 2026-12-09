// The Inbox feed follows a changed setting or a changed credential on its next call, without a window reload.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeClock, FakeTimers, ScriptedSidecar } from './fakePorts.js';
import { FakeBoard, FakeFocus, FakeGhApi, MemoryFeedStore, SETTINGS } from './feedFakes.js';
import { FeedEngine } from './feedEngine.js';
import { RateLimitError, emptyState, type DiffAnswer, type FeedSettings, type FeedState, type PrFeedPort } from './feedTypes.js';
import type { RepoResolver } from '../live/ports.js';

const NO_EVENTS: DiffAnswer = { events: [], compareNeeded: [], baseline: { prs: false, tickets: false } };
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};

class MovableRepo implements RepoResolver {
  constructor(public repo: string) {}
  async resolveRepo(): Promise<string> {
    return this.repo;
  }
}

/** A PR feed that remembers which host it was built for and can be told to fail. */
function fakeFeeds() {
  const built: string[] = [];
  const polled: string[] = [];
  const w = { fail: undefined as Error | undefined, me: 'alice-dev' };
  const prFeed = (host: string): PrFeedPort => {
    built.push(host);
    return {
      async poll(input: { me?: string }) {
        polled.push(`${host} me=${input.me ?? '-'}`);
        if (w.fail) throw w.fail;
        return { prs: {}, http: { etags: { [host]: 'e1' } }, me: w.me, failed: [] };
      },
      async compare() {
        return { total: 0, commits: [], files: [] } as never;
      },
    } as unknown as PrFeedPort;
  };
  return { prFeed, built, polled, w };
}

function rig(opts: { settings?: () => FeedSettings; store?: MemoryFeedStore; repo?: MovableRepo } = {}) {
  const clock = new FakeClock(1_000_000_000);
  const timers = new FakeTimers();
  const store = opts.store ?? new MemoryFeedStore();
  const feeds = fakeFeeds();
  const repo = opts.repo ?? new MovableRepo('ghe.one.test/acme/widget-api');
  const sidecar = new ScriptedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'dev' }, 'inbox/diff': NO_EVENTS });
  const engine = new FeedEngine({
    sidecar,
    degraded: () => undefined,
    repos: repo,
    prFeed: feeds.prFeed,
    board: new FakeBoard(true, { tickets: [] }),
    store,
    clock,
    timers,
    focus: new FakeFocus(true),
    settings: opts.settings ?? (() => SETTINGS),
  });
  return { engine, clock, timers, store, feeds, repo };
}

test('L1 cadence: a changed focusedMinutes re-arms the timer with the new delay at once', async () => {
  const live = { ...SETTINGS };
  const { engine, timers, clock } = rig({ settings: () => live });
  engine.start();
  await settle();
  const before = [...timers.armed.values()];
  assert.equal(before.length, 1);
  assert.equal(before[0]!.ms, 10 * 60_000);

  live.focusedMinutes = 2;
  engine.rearm();
  const after = [...timers.armed.values()];
  assert.equal(after.length, 1, 'the old timer was cleared, not left beside the new one');
  assert.equal(after[0]!.ms, 2 * 60_000, 'the new delay, not the old one that would have fired in up to 10 minutes');
  void clock;
});

test('L1 cadence: rearm before start does nothing and a disposed feed stays quiet', async () => {
  const { engine, timers } = rig();
  engine.rearm();
  assert.equal(timers.armed.size, 0);
  engine.start();
  await settle();
  engine.dispose();
  engine.rearm();
  assert.equal(timers.armed.size, 0);
});

test('L1 repo: a changed jobs.repo host is used by the next poll (the host and the feed map are rebuilt)', async () => {
  const { engine, feeds, repo } = rig();
  await engine.refresh({ manual: true });
  assert.deepEqual(feeds.built, ['ghe.one.test']);
  repo.repo = 'ghe.two.test/acme/widget-api';
  await engine.refresh({ manual: true });
  assert.deepEqual(feeds.built, ['ghe.one.test'], 'without a reset the first host is remembered for ever (the stale value of the research)');
  await engine.reconfigure({ host: true });
  await engine.refresh({ manual: true });
  assert.deepEqual(feeds.built, ['ghe.one.test', 'ghe.two.test']);
  assert.equal(feeds.polled.at(-1)!.startsWith('ghe.two.test'), true);
});

test('L5 backoff: a host change clears the persisted backoff, the identity and the failed state, so the next poll goes out', async () => {
  const store = new MemoryFeedStore();
  const { engine, feeds, clock, repo } = rig({ store });
  await engine.refresh({ manual: true });
  feeds.w.fail = new RateLimitError('HTTP 403: rate limit', undefined, 403);
  await engine.refresh({ manual: true });
  assert.ok(store.saved!.backoff.until > clock.now(), 'a backoff is in force');
  assert.equal(store.saved!.me.github, 'alice-dev');

  repo.repo = 'ghe.two.test/acme/widget-api';
  feeds.w.fail = undefined;
  await engine.reconfigure({ host: true });
  assert.deepEqual(store.saved!.backoff, { attempts: 0, until: 0 }, 'the 30 minute wait is gone');
  assert.equal(store.saved!.me.github, undefined, 'the old account is forgotten');
  assert.equal(engine.view.backoffUntil, undefined);
  assert.deepEqual(engine.view.errors, {}, 'the failure line is gone');

  const polls = feeds.polled.length;
  const view = await engine.refresh({ manual: false });
  assert.equal(feeds.polled.length, polls + 1, 'an AUTOMATIC poll is allowed again at once (it used to wait out the backoff)');
  assert.equal(feeds.polled.at(-1), 'ghe.two.test me=-');
  assert.deepEqual(view.errors, {});
});

test('L5 backoff: a credential change keeps the host but clears backoff, identity and ETags', async () => {
  const store = new MemoryFeedStore();
  const { engine, feeds, clock } = rig({ store });
  await engine.refresh({ manual: true });
  feeds.w.fail = new RateLimitError('HTTP 403: rate limit', undefined, 403);
  await engine.refresh({ manual: true });
  assert.ok(store.saved!.backoff.until > clock.now());
  feeds.w.fail = undefined;
  await engine.reconfigure({ credentials: true });
  assert.deepEqual(store.saved!.backoff, { attempts: 0, until: 0 });
  assert.equal(store.saved!.me.github, undefined);
  assert.deepEqual(store.saved!.http, { etags: {} }, 'ETags earned by the old account are not trusted by the new one');
  await engine.refresh({ manual: false });
  assert.deepEqual(feeds.built, ['ghe.one.test'], 'same host: the feed is kept');
});

test('L5 backoff: reconfigure re-arms the timer from the cleared state (no 30 minute wait)', async () => {
  const state: FeedState = { ...emptyState(), lastPollAt: 1_000_000_000 - 60_000, backoff: { attempts: 3, until: 1_000_000_000 + 30 * 60_000 } };
  const { engine, timers } = rig({ store: new MemoryFeedStore(state) });
  engine.start();
  await settle();
  const first = [...timers.armed.values()].at(-1)!;
  assert.ok(first.ms >= 30 * 60_000, `waits out the backoff: ${first.ms}`);
  await engine.reconfigure({ credentials: true });
  const second = [...timers.armed.values()];
  assert.equal(second.length, 1);
  assert.ok(second[0]!.ms <= 10 * 60_000, `now the normal cadence: ${second[0]!.ms}`);
});
