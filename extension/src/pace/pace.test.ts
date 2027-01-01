import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RateLimitError } from '../inbox/feedTypes.js';
import { aiLimit, aiStream, aiTurn, waitInWords } from './ai.js';
import { background, Pace, StoppedWaiting, type Ask, type Rules, type Seen, type Share } from './pace.js';
import { FileShare } from './shared.js';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
/** A clock that only moves when told, and a service that answers when told. */
function bench(rules: Partial<Rules> = {}, share?: Share) {
  let t = 1_000_000;
  let timers: { at: number; fn: () => void }[] = [];
  const p = new Pace({
    rules: () => ({ atOnce: 4, perMinute: 1_000, writeGapMs: 10_000, ...rules }),
    now: () => t,
    random: () => 0,
    after: (ms, fn) => {
      const x = { at: t + ms, fn };
      timers.push(x);
      return () => void (timers = timers.filter((y) => y !== x));
    },
    ...(share ? { share } : {}),
  });
  const log: string[] = [];
  const open = new Map<string, (s?: Seen) => void>();
  const ask = (name: string, a: Partial<Ask> = {}): Promise<void> =>
    p.enter({ service: 'jira', host: 'j', ...a }).then(
      (done) => (log.push(name), void open.set(name, done)),
      (e: Error) => void log.push(`${name}: ${e.name}`),
    );
  return {
    p,
    log,
    ask,
    now: () => t,
    byItself: (name: string, a: Partial<Ask> = {}, b = {}) => void background({ what: name, ...b }, () => ask(name, a)),
    answer: async (name: string, s: Seen = {}) => (open.get(name)!(s), await settle()),
    pass: async (ms: number) => {
      const end = t + ms;
      for (;;) {
        await settle();
        const next = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((x) => x !== next);
        t = Math.max(t, next.at);
        next.fn();
      }
      t = end;
      await settle();
    },
  };
}

test('only so many at once, the last place is the person\'s, and a person goes before the background', async () => {
  const b = bench({ atOnce: 2 });
  for (const n of ['b1', 'b2', 'b3']) b.byItself(n);
  await settle();
  assert.deepEqual(b.log, ['b1']);
  void b.ask('p1');
  void b.ask('p2');
  await settle();
  assert.deepEqual(b.log, ['b1', 'p1']);
  await b.answer('b1');
  assert.deepEqual(b.log, ['b1', 'p1', 'p2'], 'the person who came later goes first');
});

test('what was already in the line when the limit came is not sent either, and afterwards one goes alone', async () => {
  const b = bench({ atOnce: 2 });
  for (const n of ['a', 'b', 'c', 'd', 'e']) void b.ask(n, { inlineMs: 120_000 });
  await settle();
  assert.deepEqual(b.log, ['a', 'b']);
  await b.answer('a', { limited: true, waitMs: 60_000 });
  await b.answer('b', { limited: true, waitMs: 60_000 });
  await b.pass(59_000);
  assert.deepEqual(b.log, ['a', 'b'], 'nobody asks while it says wait');
  await b.pass(2_000);
  assert.deepEqual(b.log, ['a', 'b', 'c'], 'one goes to see');
  await b.answer('c');
  assert.equal(b.log.length, 4, 'it came through: the next, still at half the speed');
});

test('a person who clicked is told at once with the time; the background waits an hour and goes on', async () => {
  const b = bench();
  void b.ask('x');
  await settle();
  await b.answer('x', { limited: true, waitMs: 3_600_000 });
  const said = await b.p.enter({ service: 'jira', host: 'j' }).catch((e: unknown) => e);
  assert(said instanceof RateLimitError);
  assert.match(said.message, /^HTTP 429: Jira asked J\.O\.B\.S to slow down\. It can be asked again at \d\d:\d\d\.$/);
  assert.equal(said.retryAfterMs, 3_600_000);
  const waits: unknown[] = [];
  b.byItself('ABC-1', {}, { onWait: (w: unknown) => waits.push(w) });
  await settle();
  assert.deepEqual(b.p.waits(), [{ service: 'jira', until: b.now() + 3_600_000, what: ['ABC-1'] }]);
  await b.pass(3_600_000);
  assert.deepEqual(b.log, ['x', 'ABC-1']);
  assert.deepEqual(waits, [{ service: 'jira', until: b.now() }, undefined]);
  assert.deepEqual(b.p.waits(), []);
});

test('a limit that does not say how long doubles each time, and another host is not held', async () => {
  const b = bench();
  const quiet: number[] = [];
  for (const n of ['a', 'b', 'c']) {
    void b.ask(n);
    await settle();
    await b.answer(n, { limited: true });
    quiet.push(b.p.coolingFor({ service: 'jira', host: 'j' }));
    await b.pass(quiet.at(-1)!);
  }
  assert.deepEqual(quiet, [30_000, 60_000, 120_000]);
  void b.ask('d');
  await settle();
  await b.answer('d', { limited: true });
  void b.ask('other', { host: 'k' });
  await settle();
  assert.equal(b.log.at(-1), 'other');
});

test('the background stops at the last tenth of the allowance, and the person goes on until it is gone', async () => {
  const b = bench();
  void b.ask('a', { resource: 'core' });
  await settle();
  await b.answer('a', { limit: 100, remaining: 10, resetAt: b.now() + 600_000 });
  b.byItself('late', { resource: 'core' });
  b.byItself('search', { resource: 'search' });
  void b.ask('p', { resource: 'core' });
  await settle();
  assert.deepEqual(b.log, ['a', 'search', 'p'], 'another limit of the same host is its own');
  await b.answer('p', { limit: 100, remaining: 0, resetAt: b.now() + 600_000 });
  void b.ask('p2', { resource: 'core' });
  await settle();
  assert.equal(b.log.at(-1), 'p2: RateLimitError', 'nothing is left: it is not even asked');
  await b.pass(600_000);
  assert.equal(b.log.at(-1), 'late');
});

test('under half of the allowance, the background spreads what is left over the time until it is whole again', async () => {
  const b = bench();
  void b.ask('a');
  await settle();
  await b.answer('a', { limit: 100, remaining: 40, resetAt: b.now() + 300_000 }); // 30 to spare in 300 s: one every 10 s
  for (const n of ['b1', 'b2', 'b3']) b.byItself(n);
  await b.pass(1_000);
  assert.equal(b.log.length, 2);
  await b.pass(9_000);
  assert.equal(b.log.length, 3);
});

test('an allowance that grows back bit by bit (Jira Data Center) holds the background only as long as it takes', async () => {
  const b = bench();
  void b.ask('a');
  await settle();
  await b.answer('a', { limit: 50, remaining: 3, refillPerMs: 5 / 1_000 }); // the last tenth is 5, so 3 are missing
  b.byItself('b');
  await b.pass(500);
  assert.equal(b.log.length, 1);
  await b.pass(200);
  assert.equal(b.log.length, 2);
});

test('never more than so many a minute, and the background leaves a part of them', async () => {
  const b = bench({ perMinute: 10, atOnce: 100 });
  for (let i = 0; i < 12; i++) b.byItself(`b${i}`);
  await settle();
  assert.equal(b.log.length, 7);
  for (let i = 0; i < 5; i++) void b.ask(`p${i}`);
  await settle();
  assert.equal(b.log.length, 10);
  await b.pass(60_001);
  assert(b.log.length >= 14 && b.log.length <= 20, String(b.log.length));
});

test('two writes of the background stand ten seconds apart; reads and a person\'s write do not wait for that', async () => {
  const b = bench();
  for (const n of ['w1', 'w2']) b.byItself(n, { write: true });
  b.byItself('r');
  void b.ask('mine', { write: true });
  await settle();
  assert.deepEqual(new Set(b.log), new Set(['w1', 'mine', 'r']));
  for (const n of ['w1', 'mine', 'r']) await b.answer(n);
  await b.pass(10_000);
  assert.equal(b.log.at(-1), 'w2');
});

test('work that is stopped lets go of its wait; work that is paused keeps its place and sends nothing', async () => {
  const b = bench();
  void b.ask('a');
  await settle();
  await b.answer('a', { limited: true, waitMs: 60_000 });
  let stop = false;
  let pause = true;
  b.byItself('s', {}, { stopped: () => stop });
  b.byItself('p', {}, { paused: () => pause });
  await b.pass(5_000);
  stop = true;
  await b.pass(3_000);
  assert.equal(b.log.at(-1), `s: ${new StoppedWaiting().name}`);
  await b.pass(120_000);
  assert(!b.log.includes('p'));
  pause = false;
  await b.pass(3_000);
  assert.equal(b.log.at(-1), 'p');
});

test('what one window learns holds in the others, through a file that may be missing or broken', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pace-'));
  try {
    const f = join(dir, 'in', 'pace.json');
    const t = 1_000_000;
    const one = bench({}, new FileShare(f, () => t));
    void one.ask('a');
    await settle();
    await one.answer('a', { limited: true, waitMs: 60_000 });
    assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), { 'jira:j': t + 60_000 });
    const two = bench({}, new FileShare(f, () => t));
    void two.ask('b');
    await settle();
    assert.deepEqual(two.log, ['b: RateLimitError']);
    writeFileSync(f, '{broken');
    assert.deepEqual(new FileShare(f, () => t).read(), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a model that says slow down is asked again by itself after the time it names; a used-up budget and another error are not', async () => {
  const b = bench({ perMinute: 100 });
  let n = 0;
  const got = background({ what: 'ABC-1' }, () => aiTurn(async () => (++n < 3 ? Promise.reject(new Error("Sorry, you've hit a rate limit. Please try again in 2 minutes.")) : 'the answer'), b.p));
  await b.pass(119_000);
  assert.equal(n, 1);
  await b.pass(1_000);
  assert.equal(n, 2);
  await b.pass(120_000);
  assert.equal(await got, 'the answer');
  await assert.rejects(aiTurn(async () => Promise.reject(new Error('quota exceeded: try again in 20 days')), b.p), /quota exceeded/);
  await assert.rejects(aiTurn(async () => Promise.reject(new Error('the model does not exist')), b.p), /does not exist/);
  assert.equal(b.p.coolingFor({ service: 'ai' }), 0);
});

test('a chat that is cut by a limit says so, holds the next call, and is not begun again', async () => {
  const b = bench();
  const seen: string[] = [];
  const s = await aiStream(async () => (async function* () { yield 'half'; throw new Error('429 Too Many Requests'); })(), b.p);
  await assert.rejects(async () => { for await (const x of s) seen.push(x); }, /429/);
  assert.deepEqual(seen, ['half']);
  assert.equal(b.p.coolingFor({ service: 'ai' }), 30_000);
  const left = await aiStream(async () => (async function* () { yield 1; yield 2; })(), bench({ atOnce: 1 }).p);
  for await (const _ of left) break; // leaving early gives the place back
});

test('what a model says about a limit is understood', () => {
  const m = 60_000;
  for (const [text, ms] of [['try again in 30 seconds', 30_000], ['Please wait 1 hour 5 minutes', 65 * m], ['retry after 2m', 2 * m], ['in about 3 hours', 180 * m], ['nothing here', undefined]] as const) assert.equal(waitInWords(text), ms, text);
  for (const text of ['Too Many Requests', 'HTTP 429', 'chat_rate_limited', 'user_weekly_rate_limited', 'The model is overloaded', "You've been rate-limited"]) assert(aiLimit(new Error(text)), text);
  for (const text of ['blocked by policy', 'You have no credits left', 'timed out', 'monthly quota exceeded']) assert.equal(aiLimit(new Error(text)), undefined, text);
});
