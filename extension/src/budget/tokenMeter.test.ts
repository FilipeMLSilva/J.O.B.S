// The token report's figures, from made-up rows: the real session database layout (made here with node:sqlite), rows with missing fields, the model asked
// for against the model used, and the report's answers.

import '../testEnv.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { readTurnRows } from './chatCredits.js';
import { chatCalls, familyOf, jobsCalls, matchTurns, parseUsage, sameModel, sumBy, sumOf, titleParts, totalTokens, TokenMeter, SLICE, type Collected } from './tokenMeter.js';
import { periodStart, tokenReport } from './tokenReport.js';
import type { CreditRow } from './credits.js';
import type { TurnLine } from './turnLog.js';

const NOW = Date.UTC(2026, 11, 31, 12, 0, 0);
const MIN = 60_000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-tokens-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

interface Turn {
  id: string;
  usage: unknown;
  at?: number;
}

function makeDb(dir: string, id: string, turns: Turn[], opts: { timing?: boolean } = {}): string {
  const get = (process as unknown as { getBuiltinModule: (id: string) => unknown }).getBuiltinModule;
  const { DatabaseSync } = get('node:sqlite') as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void } };
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  const file = path.join(dir, id, 'session.db');
  const db = new DatabaseSync(file);
  db.exec('create table turns (id text primary key, event_id text); create table turn_usage (turn_id text primary key, usage text not null)');
  if (opts.timing !== false) db.exec('create table reasoning_timing (response_id text primary key, turn_id text, started_at text, duration integer)');
  turns.forEach((t, i) => {
    db.prepare('insert into turns (id) values (?)').run(t.id);
    db.prepare('insert into turn_usage (turn_id, usage) values (?, ?)').run(t.id, typeof t.usage === 'string' ? t.usage : JSON.stringify(t.usage));
    if (t.at !== undefined) db.prepare('insert into reasoning_timing values (?, ?, ?, 1)').run(`r${i}`, t.id, new Date(t.at).toISOString());
  });
  db.close();
  return file;
}

/** A turn as VS Code's agent host writes it: the last call on top, the whole turn per model in `_meta`. */
function usage(model: string, input: number, cachedRead: number, output: number, credits?: number) {
  const totals = [{ model, inputTokens: input, cachedTokens: cachedRead, outputTokens: output }];
  return {
    model,
    inputTokens: 7,
    outputTokens: 7,
    _meta: { turnTokenTotals: totals, directTurnTokenTotals: totals, ...(credits === undefined ? {} : { copilotUsage: { totalNanoAiu: credits * 1e9 } }) },
  };
}

function line(session: string, at: number, requested: string, title = 'Dev - ABC-1', trigger = 'fix'): TurnLine {
  return { at, title, session, trigger, requested, role: 'development' };
}

const credit = (over: Partial<CreditRow>): CreditRow => ({ at: NOW, role: 'review', model: 'claude-sonnet-5.5', inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100, credits: 0.3, rates: 'sonnet', estimated: true, ...over });

test("a turn's whole totals are read, not its last call; a row without them is partial", () => {
  const whole = parseUsage(JSON.stringify(usage('claude-opus-5.5', 50_000, 40_000, 900, 12)))!;
  assert.deepEqual(whole.parts, [{ model: 'claude-opus-5.5', tokensIn: 50_000, cached: 40_000, tokensOut: 900 }]);
  assert.equal(whole.credits, 12);
  assert.equal(whole.partial, false);
  const last = parseUsage('{"model":"claude-sonnet-5.5","outputTokens":5}')!;
  assert.deepEqual(last.parts, [{ model: 'claude-sonnet-5.5', tokensOut: 5 }]);
  assert.equal(last.credits, undefined);
  assert.equal(last.partial, true);
  assert.deepEqual(parseUsage('{}')!.parts, [{}]);
  assert.equal(parseUsage('not json'), undefined);
  // More cached than input: reported apart, so the input is both.
  assert.deepEqual(parseUsage('{"inputTokens":10,"cacheReadTokens":90}')!.parts, [{ tokensIn: 100, cached: 90 }]);
});

test('a missing figure is never 0: not in a call, not in a sum', () => {
  const calls = chatCalls({ id: 'aaaaaaaa-1', changedAt: NOW, rows: [{ turnId: 't1', usage: '{}' }, { turnId: 't2', usage: '{"model":"claude-sonnet-5.5","inputTokens":100}' }] }, []);
  assert.equal(calls.length, 2);
  for (const k of ['tokensIn', 'cached', 'tokensOut', 'credits'] as const) assert.ok(!(k in calls[0]!), k);
  assert.equal(calls[0]!.model, 'unknown');
  const s = sumOf(calls);
  assert.equal(s.tokensIn, 100);
  assert.equal(s.tokensOut, undefined);
  assert.equal(s.cached, undefined);
  assert.equal(s.credits, undefined);
  assert.equal(s.unknownTokens, 2);
  assert.equal(s.unknownCredits, 2);
  assert.equal(totalTokens(sumOf([calls[0]!])), undefined);
  // J.O.B.S writes 0 cached because it cannot see the cache: that is unknown too.
  assert.ok(!('cached' in jobsCalls([credit({})])[0]!));
});

test('the model asked for against the model used', () => {
  assert.ok(sameModel('claude-opus-5.5', 'Claude Opus 5.5'));
  assert.ok(sameModel('claude-haiku-4.5', 'claude-haiku-4.5-20251001'));
  assert.ok(sameModel('auto', 'claude-sonnet-5.5'));
  assert.ok(!sameModel('claude-opus-5.5', 'claude-sonnet-5.5'));
  assert.ok(!sameModel('gpt-9', 'gpt-9-mini'));
});

test('logged turns match rows by time; a typed turn matches none; without times only equal counts pair up', () => {
  const rows = [{ turnId: 'a', usage: '{}', startedAt: NOW + 2000 }, { turnId: 'b', usage: '{}', startedAt: NOW + 5 * MIN }, { turnId: 'c', usage: '{}', startedAt: NOW + 60 * MIN }];
  const lines = [line('s', NOW + 60 * MIN - 1000, 'm2'), line('s', NOW, 'm1')];
  assert.deepEqual(matchTurns(rows, lines).map((l) => l?.requested), ['m1', undefined, 'm2']);
  const untimed = [{ turnId: 'a', usage: '{}' }, { turnId: 'b', usage: '{}' }];
  assert.deepEqual(matchTurns(untimed, lines).map((l) => l?.requested), ['m1', 'm2']);
  assert.deepEqual(matchTurns(untimed, [lines[0]!]).map((l) => l?.requested), [undefined, undefined]);
});

test('a sub-agent on a cheaper model is counted under it and is not a mismatch; the turn on another model is', () => {
  const totals = [{ model: 'claude-opus-5.5', inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 0 }, { model: 'claude-sonnet-5.5', inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 0 }];
  const u = { model: 'claude-opus-5.5', _meta: { turnTokenTotals: totals, directTurnTokenTotals: [totals[0]], copilotUsage: { totalNanoAiu: 900e9 } } };
  const calls = chatCalls({ id: 's', changedAt: NOW, rows: [{ turnId: 't', usage: JSON.stringify(u), startedAt: NOW }] }, [line('s', NOW, 'claude-opus-5.5')]);
  assert.deepEqual(calls.map((c) => [c.model, c.mismatch, c.credits]), [['claude-opus-5.5', undefined, 600], ['claude-sonnet-5.5', undefined, 300]]);
  const other = chatCalls({ id: 's', changedAt: NOW, rows: [{ turnId: 't', usage: JSON.stringify(usage('claude-sonnet-5.5', 10, 0, 1)), startedAt: NOW }] }, [line('s', NOW, 'claude-opus-5.5')]);
  assert.equal(other[0]!.mismatch, 'claude-sonnet-5.5');
  assert.equal(other[0]!.requested, 'claude-opus-5.5');
});

test('ticket and step come from the logged turn or the chat title', () => {
  assert.deepEqual(titleParts('Review - abc-12 - second pass'), { kind: 'review', ticket: 'ABC-12' });
  assert.deepEqual(titleParts('A question'), {});
  const [typed] = chatCalls({ id: 's', changedAt: NOW, title: 'PO - XY-3', rows: [{ turnId: 't', usage: '{}', startedAt: NOW }] }, []);
  assert.deepEqual([typed!.ticket, typed!.step, typed!.trigger], ['XY-3', 'po', 'typed']);
});

test('the meter joins the three sources from real files, newest sessions only, and re-reads only what changed', async () => {
  const storage = path.join(root, 'storage');
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(storage, { recursive: true });
  const rows = [
    credit({ key: 'abc-1', at: NOW - MIN, outputTokens: 500 }),
    credit({ role: 'summarize', model: 'claude-haiku-4.5', at: NOW - 40 * 24 * 60 * MIN }),
  ];
  fs.writeFileSync(path.join(storage, 'credits.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\nbroken\n`);
  fs.writeFileSync(path.join(storage, 'turns.jsonl'), `${JSON.stringify(line('11111111-aaaa', NOW - 10 * MIN, 'claude-opus-5.5'))}\n`);
  const db = makeDb(sessions, '11111111-aaaa', [
    { id: 't1', at: NOW - 10 * MIN, usage: usage('claude-sonnet-5.5', 40_000, 30_000, 2_000, 8) },
    { id: 't2', at: NOW - 5 * MIN, usage: '{"model":"claude-sonnet-5.5"}' },
  ]);
  makeDb(sessions, '22222222-bbbb', [{ id: 'u1', usage: usage('claude-opus-5.5', 10, 0, 10) }], { timing: false });
  assert.deepEqual(readTurnRows(db)!.map((r) => [r.turnId, r.startedAt]), [['t1', NOW - 10 * MIN], ['t2', NOW - 5 * MIN]]);
  assert.equal(readTurnRows(path.join(sessions, 'none', 'session.db')), undefined);
  // The second session last changed two months ago: it is not opened.
  const old = new Date(NOW - 60 * 24 * 60 * MIN);
  fs.utimesSync(path.join(sessions, '22222222-bbbb', 'session.db'), old, old);
  fs.utimesSync(db, new Date(NOW), new Date(NOW));
  const reads: string[] = [];
  const meter = new TokenMeter({ storageDir: storage, sessionDir: sessions, read: (p) => (reads.push(p), readTurnRows(p)) });
  const since = NOW - 24 * 60 * MIN;
  const got = await meter.collect(since);
  assert.deepEqual(got.calls.map((c) => [c.source, c.ticket, c.step, c.tokensOut]), [['chat', 'ABC-1', 'fix', 2000], ['chat', 'ABC-1', 'dev', undefined], ['jobs', 'ABC-1', 'review', 500]]);
  assert.equal(got.sessions, 1);
  assert.equal(got.calls[0]!.mismatch, 'claude-sonnet-5.5');
  assert.equal(got.calls[0]!.credits, 8);
  await meter.collect(since);
  assert.equal(reads.length, 1);
  fs.utimesSync(db, new Date(NOW + MIN), new Date(NOW + MIN));
  await meter.collect(since);
  assert.equal(reads.length, 2);
});

test('200 sessions are read in slices with a pause between, newest first; an unreadable one is counted and tried again', async () => {
  const sessions = path.join(root, 'many');
  for (let i = 0; i < 200; i++) {
    const dir = path.join(sessions, `session-${String(i).padStart(4, '0')}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.db'), 'x');
    fs.utimesSync(path.join(dir, 'session.db'), new Date(NOW + i * 1000), new Date(NOW + i * 1000));
  }
  const events: string[] = [];
  let bad = true;
  const meter = new TokenMeter({
    storageDir: path.join(root, 'empty'),
    sessionDir: sessions,
    read: (p) => {
      const id = path.basename(path.dirname(p));
      events.push(id);
      return bad && id === 'session-0100' ? undefined : [];
    },
    pause: async () => void events.push('pause'),
  });
  const first = await meter.collect(NOW);
  const reads = events.filter((e) => e !== 'pause');
  assert.equal(reads.length, 200);
  assert.equal(reads[0], 'session-0199');
  let run = 0;
  for (const e of events) {
    run = e === 'pause' ? 0 : run + 1;
    assert.ok(run <= SLICE);
  }
  assert.equal(first.unread, 1);
  bad = false;
  events.length = 0;
  assert.equal((await meter.collect(NOW)).unread, 0);
  assert.deepEqual(events.filter((e) => e !== 'pause'), ['session-0100']);
});

function collected(): Collected {
  const chat = chatCalls(
    { id: 's', changedAt: NOW, rows: [{ turnId: 't', usage: JSON.stringify(usage('claude-sonnet-5.5', 3000, 1500, 0, 50)), startedAt: NOW }] },
    [line('s', NOW, 'claude-opus-5.5')],
  );
  const jobs = jobsCalls(['ABC-2', 'ABC-3', 'ABC-4', 'ABC-5', 'ABC-6'].map((key, i) => credit({ key, credits: 10 - i, inputTokens: 1000, outputTokens: 0, model: 'claude-haiku-4.5' })));
  return { calls: [...chat, ...jobs], sessions: 1, unread: 0 };
}

test('the report answers first: total and family shares, the five dearest tickets with their dearest step, the wrong-model turns, the cached input', () => {
  const found = collected();
  assert.equal(familyOf('claude-haiku-4.5'), 'haiku');
  assert.equal(sumBy(found.calls, (c) => c.ticket)[0]!.key, 'ABC-1');
  const md = tokenReport(found, 'Today');
  const top = md.slice(0, md.indexOf('## By ticket'));
  assert.match(top, /\*\*8,000 tokens\*\*/);
  assert.match(top, /haiku: 5,000 tokens, 62\.5%/);
  assert.match(top, /sonnet: 3,000 tokens, 37\.5%/);
  assert.match(top, /1\. \*\*ABC-1\*\*: 50 credits[^\n]*fix/);
  assert.match(top, /5\. \*\*ABC-5\*\*/);
  assert.doesNotMatch(top, /ABC-6/);
  assert.match(top, /ABC-1, fix: asked for claude-opus-5\.5, ran on claude-sonnet-5\.5/);
  assert.match(top, /1,500 of 3,000 input tokens \(50%\)/);
});

test('periods start at local midnight: today, seven days with today, the first of the month', () => {
  const now = new Date(2026, 11, 31, 15, 30).getTime();
  assert.equal(periodStart('today', now), new Date(2026, 11, 31).getTime());
  assert.equal(periodStart('week', now), new Date(2026, 11, 25).getTime());
  assert.equal(periodStart('month', now), new Date(2026, 11, 1).getTime());
});
