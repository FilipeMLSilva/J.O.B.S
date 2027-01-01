// The load that made people meet limits: five development runs, a board read, a list that is polled and a person who clicks, all at once, against services that
// really count. What is measured is how often a service had to say no.
import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpClient, type HttpRequest, type HttpResponse } from '../github/http.js';
import { background, Pace, type Service } from './pace.js';
import { aiTurn } from './ai.js';

/** A clock that jumps to the next thing that waits, so an hour takes a moment. */
function world() {
  let t = 1_000_000_000_000;
  const q: { at: number; n: number; fn: () => void }[] = [];
  let n = 0;
  const after = (ms: number, fn: () => void): (() => void) => {
    const x = { at: t + ms, n: n++, fn };
    q.push(x);
    return () => void (q.includes(x) && q.splice(q.indexOf(x), 1));
  };
  const sleep = (ms: number): Promise<void> => new Promise((r) => after(ms, r));
  const run = async (work: Promise<unknown>): Promise<void> => {
    let over = false;
    void work.finally(() => (over = true)).catch(() => undefined);
    for (;;) {
      await new Promise((r) => setImmediate(r));
      if (over) return void (await work);
      q.sort((a, b) => a.at - b.at || a.n - b.n);
      const x = q.shift();
      if (!x) throw new Error('everything waits and nothing will wake it');
      t = Math.max(t, x.at);
      x.fn();
    }
  };
  return { now: () => t, after, sleep, run };
}
type World = ReturnType<typeof world>;

const RULES: Record<Service, { atOnce: number; perMinute: number; writeGapMs: number }> = { jira: { atOnce: 4, perMinute: 120, writeGapMs: 10_000 }, github: { atOnce: 4, perMinute: 180, writeGapMs: 2_000 }, confluence: { atOnce: 3, perMinute: 60, writeGapMs: 5_000 }, servicenow: { atOnce: 3, perMinute: 60, writeGapMs: 5_000 }, ai: { atOnce: 3, perMinute: 30, writeGapMs: 0 } };
const keeper = (w: World): Pace => new Pace({ rules: (s) => RULES[s], now: w.now, after: w.after, random: () => 0.5 });

/** Jira Data Center's own way of counting: a bucket that fills bit by bit. */
function jira(w: World, size: number, perSecond: number, says: boolean) {
  let left = size;
  let at = w.now();
  const c = { sent: 0, no: 0 };
  const send = async (_r: HttpRequest): Promise<HttpResponse> => {
    await w.sleep(150);
    left = Math.min(size, left + ((w.now() - at) / 1000) * perSecond);
    at = w.now();
    c.sent++;
    const ok = left >= 1;
    if (ok) left -= 1;
    else c.no++;
    return { status: ok ? 200 : 429, text: '{}', headers: says ? { 'x-ratelimit-limit': String(size), 'x-ratelimit-remaining': String(Math.floor(left)), 'x-ratelimit-interval-seconds': '1', 'x-ratelimit-fillrate': String(perSecond), ...(ok ? {} : { 'retry-after': '5' }) } : {} };
  };
  return { c, send };
}

async function load(w: World, http: HttpClient | undefined, send: (r: HttpRequest) => Promise<HttpResponse>): Promise<{ failed: number; slowestClick: number }> {
  let failed = 0;
  let slowestClick = 0;
  const get = (u: string): HttpRequest => ({ method: 'GET', url: `https://j.test/rest/api/2/${u}` });
  const ask = async (r: HttpRequest): Promise<void> => {
    const res = http ? await http.request(r).catch(() => undefined) : await send(r);
    if (res?.status !== 200) failed++;
  };
  const runs = [1, 2, 3, 4, 5].map((k) => background({ what: `ABC-${k}` }, async () => {
    for (let round = 0; round < 12; round++) {
      await Promise.all(Array.from({ length: 12 }, (_, i) => ask(get(`issue/ABC-${k}-${round}-${i}`))));
      await ask({ method: 'POST', url: `https://j.test/rest/api/2/issue/ABC-${k}/comment`, body: '{}', retries: 0 });
      await w.sleep(4_000);
    }
  }));
  const clicks = (async () => {
    for (let i = 0; i < 30; i++) {
      await w.sleep(3_000);
      const from = w.now();
      await ask(get(`issue/click-${i}`));
      slowestClick = Math.max(slowestClick, w.now() - from);
    }
  })();
  await Promise.all([...runs, clicks]);
  return { failed, slowestClick };
}

test('five runs and a person on a Jira that says what is left: it never has to say no', async (t) => {
  const w = world();
  const j = jira(w, 60, 2, true);
  let out = { failed: 0, slowestClick: 0 };
  await w.run(load(w, new HttpClient({ transport: j, pace: { pace: keeper(w), service: 'jira' }, now: w.now, sleep: w.sleep }), j.send).then((x) => (out = x)));
  t.diagnostic(`${j.c.sent} requests, ${j.c.no} refused, slowest click ${out.slowestClick} ms`);
  assert.equal(j.c.sent, 5 * 12 * 13 + 30);
  assert.equal(j.c.no, 0);
  assert.equal(out.failed, 0);
  assert(out.slowestClick < 1_500, `a click waited ${out.slowestClick} ms`);
});

test('the same load without the pace keeper is refused hundreds of times: the test can tell', async (t) => {
  const w = world();
  const j = jira(w, 60, 2, true);
  await w.run(load(w, undefined, j.send));
  t.diagnostic(`${j.c.sent} requests, ${j.c.no} refused`);
  assert(j.c.no > 300, String(j.c.no));
});

test('on a Jira that says nothing before it refuses, the refusals are few, and no run fails of them', async (t) => {
  const w = world();
  const j = jira(w, 30, 1, false);
  const http = new HttpClient({ transport: j, pace: { pace: keeper(w), service: 'jira' }, now: w.now, sleep: w.sleep });
  const got: number[] = [];
  await w.run(Promise.all([1, 2, 3, 4, 5].map((k) => background({ what: `ABC-${k}` }, async () => {
    for (let i = 0; i < 100; i++) got.push((await http.request({ method: 'GET', url: `https://j.test/rest/api/2/issue/${k}-${i}` })).status);
  }))));
  t.diagnostic(`${j.c.sent} requests, ${j.c.no} refused`);
  assert.equal(got.length, 500);
  assert(got.every((s) => s === 200));
  assert(j.c.no <= 25, `${j.c.no} refusals of ${j.c.sent}`);
});

test('ten flows ask a model that allows eight calls a minute and names its time: every one is answered', async (t) => {
  const w = world();
  const p = keeper(w);
  let calls: number[] = [];
  let no = 0;
  const model = async (): Promise<string> => {
    await w.sleep(2_000);
    calls = calls.filter((t) => t > w.now() - 60_000);
    if (calls.length >= 8) throw (no++, new Error('You have been rate-limited. Please try again in 45 seconds.'));
    calls.push(w.now());
    return 'answer';
  };
  const got: string[] = [];
  await w.run(Promise.all(Array.from({ length: 10 }, (_, k) => background({ what: `flow ${k}` }, async () => {
    for (let i = 0; i < 6; i++) got.push(await aiTurn(model, p));
  }))));
  t.diagnostic(`60 answers, ${no} refusals`);
  assert.equal(got.length, 60);
  assert(no <= 12, `${no} refusals`);
});
