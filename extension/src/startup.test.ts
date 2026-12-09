// start-up is measurable. Timing marks go to the output channel and to `startup.jsonl` in global storage (local only); the
// Health report shows the last start's phases.

import './testEnv.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { appendMark, lastStartup, markLine, startupSection, StartupTimer } from './startup.js';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-startup-'));

test('17.7: marks carry the time since the start and since the previous mark', { timeout: 10_000 }, () => {
  let t = 1000;
  const timer = new StartupTimer('s1', () => t, 1000);
  t = 1040;
  const a = timer.mark('storage');
  t = 1100;
  const b = timer.mark('sidecar-started');
  assert.deepEqual([a.atMs, a.sinceMs, b.atMs, b.sinceMs], [40, 40, 100, 60]);
  assert.equal(timer.marks().length, 2);
  assert.match(markLine(b), /\+100 ms.*sidecar-started.*60 ms/);
});

test('17.7: a mark is appended to startup.jsonl, and the last start is read back by its own id only', { timeout: 10_000 }, () => {
  const dir = tmp();
  const first = new StartupTimer('old', () => 5, 0);
  appendMark(dir, first.mark('activate-begin'), 'old');
  let t = 0;
  const timer = new StartupTimer('new', () => t, 0);
  t = 30;
  appendMark(dir, timer.mark('storage'), 'new');
  t = 90;
  appendMark(dir, timer.mark('all-registered'), 'new');
  const last = lastStartup(dir)!;
  assert.equal(last.id, 'new');
  assert.deepEqual(last.marks.map((m) => m.name), ['storage', 'all-registered']);
  assert.equal(last.totalMs, 90);
  assert.ok(fs.readFileSync(path.join(dir, 'startup.jsonl'), 'utf8').split('\n').filter(Boolean).every((l) => JSON.parse(l).id), 'one JSON object per line');
});

test('17.7: no file, an unreadable file or a garbage line is no start, never a throw', { timeout: 10_000 }, () => {
  const dir = tmp();
  assert.equal(lastStartup(dir), undefined);
  fs.writeFileSync(path.join(dir, 'startup.jsonl'), 'not json\n{"broken\n');
  assert.equal(lastStartup(dir), undefined);
});

test('17.7: the file stays bounded', { timeout: 10_000 }, () => {
  const dir = tmp();
  const timer = new StartupTimer('x', () => 1, 0);
  for (let i = 0; i < 4000; i++) appendMark(dir, timer.mark(`mark-${i}`), 'x');
  assert.ok(fs.statSync(path.join(dir, 'startup.jsonl')).size < 400_000);
  assert.equal(lastStartup(dir)!.marks.at(-1)!.name, 'mark-3999');
});

test('17.7: the Health report section names each phase and the total, or says there is no record', { timeout: 10_000 }, () => {
  const dir = tmp();
  assert.match(startupSection(undefined), /No start-up record/);
  let t = 0;
  const timer = new StartupTimer('s', () => t, 0);
  t = 25;
  appendMark(dir, timer.mark('storage'), 's');
  t = 400;
  appendMark(dir, timer.mark('all-registered'), 's');
  const text = startupSection(lastStartup(dir));
  assert.match(text, /## Last start/);
  assert.match(text, /storage[^\n]*25 ms/);
  assert.match(text, /all-registered[^\n]*375 ms/);
  assert.match(text, /400 ms/);
});
