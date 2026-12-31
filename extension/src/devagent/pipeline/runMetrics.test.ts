// The figures of runMetrics.ts, worked out by hand from journals written by the real RunJournal.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import '../../testEnv.js';
import { RunJournal } from './runJournal.js';
import { metricsMarkdown, metricsOf, readRuns } from './runMetrics.js';

const MIN = 60_000;
/** A journal whose clock the test moves. */
function world(): { dir: string; j: RunJournal; at: (min: number) => void; ask: (key: string, id: string, step: string, title: string) => void; answer: (key: string, id: string, step: string, a: Record<string, unknown>) => void; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-metrics-'));
  let now = 0;
  const j = new RunJournal(dir, () => now);
  return {
    dir,
    j,
    at: (min) => (now = Date.UTC(2026, 11, 1) + min * MIN),
    ask: (key, gateId, step, title) => j.append(key, 'gate', { event: 'asked', step, gateId, title }),
    answer: (key, gateId, step, a) => j.append(key, 'gate', { event: 'answered', step, gateId, ...a }),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('a clean run, a run that got in the way and a ticket worked on again are told apart', () => {
  const w = world();
  try {
    // ABC-1: one run, 30 min, 10 of them at the plan question; delivered
    w.at(0);
    w.j.begin('ABC-1', 'r1');
    w.at(5);
    w.ask('ABC-1', 'g1', 'planning', 'approve the plan for ABC-1?');
    w.at(15);
    w.answer('ABC-1', 'g1', 'planning', { action: 'approve' });
    w.j.append('ABC-1', 'command', { command: 'npm test', cwd: '/w', code: 0, ms: 60_000, timedOut: false });
    w.at(30);
    w.j.end('ABC-1', { kind: 'delivered' });
    // ABC-2: a first run that stops, then a second one with two questions about trouble (one waved through, one sent back) and suites run again; delivered, then opened again
    w.at(40);
    w.j.begin('ABC-2', 'r1');
    w.at(50);
    w.j.end('ABC-2', { kind: 'uncommitted', text: 'Stopped before Tests: 2 suite(s) of ABC-2 are open. More words.' });
    w.at(60);
    w.j.begin('ABC-2', 'r2');
    w.ask('ABC-2', 'g2', 'steps-open', 'J.O.B.S: Tests is still open on ABC-2');
    w.at(62);
    w.answer('ABC-2', 'g2', 'steps-open', { action: 'approve' });
    w.ask('ABC-2', 'g3', 'self-review', '3 findings open on ABC-2');
    w.at(63);
    w.answer('ABC-2', 'g3', 'self-review', { action: 'revise', instructions: 'fix them' });
    w.ask('ABC-2', 'g4', 'tests', 'x');
    w.answer('ABC-2', 'g4', 'tests', { action: 'approve', auto: 'autonomous' });
    for (const code of [1, 0, 0, 0]) w.j.append('ABC-2', 'command', { command: 'npm test', cwd: '/w', code, ms: 30_000, timedOut: false });
    w.j.append('ABC-2', 'command', { command: 'npm run e2e', cwd: '/w', code: null, ms: 600_000, timedOut: true });
    w.at(80);
    w.j.end('ABC-2', { kind: 'delivered' });
    w.at(90);
    w.j.begin('ABC-2', 'r3');
    w.at(91);
    // ABC-3 never ended
    w.j.begin('ABC-3', 'r1');

    const { runs, unread } = readRuns(w.dir, 0);
    const m = metricsOf(runs);
    assert.equal(unread, 0);
    assert.deepEqual(
      { runs: m.runs, tickets: m.tickets, delivered: m.delivered, unaided: m.unaided, reopened: m.reopened, perTicket: m.runsPerDelivered, asked: m.asked, unended: m.unended },
      { runs: 5, tickets: 3, delivered: 2, unaided: 1, reopened: ['ABC-2'], perTicket: 1.5, asked: 3, unended: 2 },
    );
    assert.equal(m.waitedMs, 13 * MIN, '10 at the plan, 2 and 1 at the trouble questions; the automatic answer is not a wait');
    assert.equal(m.workedMs, (20 + 10 + 17) * MIN);
    assert.deepEqual(m.wavedThrough, [{ title: 'Tests is still open on KEY', times: 1 }]);
    assert.deepEqual(m.stops, [{ reason: 'Stopped before Tests: N suite(s) of KEY are open.', times: 1 }]);
    assert.deepEqual(m.repeated, [{ command: 'npm test', times: 2, ms: 60_000 }], 'the first pass was needed, and so was the failing run before it');
    assert.deepEqual(m.timedOut, [{ command: 'npm run e2e', times: 1 }]);
    const md = metricsMarkdown(m);
    assert.match(md, /2 of 3 \(67%\)/);
    assert.match(md, /ABC-2/);
  } finally {
    w.done();
  }
});

test('the period counts by when a run began, and a journal that cannot be read is said, not skipped in silence', () => {
  const w = world();
  try {
    w.at(0);
    w.j.begin('ABC-1', 'old');
    w.j.end('ABC-1', { kind: 'delivered' });
    w.at(100);
    const p = w.j.begin('ABC-1', 'new');
    w.j.end('ABC-1', { kind: 'uncommitted', text: 'You declined the plan.' });
    writeFileSync(p.replace('new.jsonl', 'broken.jsonl'), 'not json\n');
    const { runs, unread } = readRuns(w.dir, Date.UTC(2026, 11, 1) + 50 * MIN);
    assert.deepEqual(runs.map((r) => r.runId), ['new']);
    assert.equal(unread, 1);
    assert.match(metricsMarkdown(metricsOf([]), 1), /1 run journal/);
  } finally {
    w.done();
  }
});
