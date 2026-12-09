import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDuration } from './format.js';

test('a true zero duration is 0m, never <1m', () => {
  assert.equal(formatDuration(0), '0m');
});

test('a positive duration under a minute is <1m, never conflated with a true zero', () => {
  assert.equal(formatDuration(30_000), '<1m');
  assert.equal(formatDuration(1), '<1m');
});

test('minutes only', () => {
  assert.equal(formatDuration(48 * 60_000), '48m');
});

test('hours and minutes', () => {
  assert.equal(formatDuration((2 * 60 + 14) * 60_000), '2h 14m');
});

test('exact hours drop the minutes unit rather than print 0m', () => {
  assert.equal(formatDuration(3 * 60 * 60_000), '3h');
});

test('days and hours', () => {
  assert.equal(formatDuration((2 * 24 + 3) * 60 * 60_000), '2d 3h');
});

test('exact days drop the hours unit', () => {
  assert.equal(formatDuration(2 * 24 * 60 * 60_000), '2d');
});

test('never more than two units — minutes are dropped once days are shown', () => {
  const ms = (2 * 24 * 60 + 3 * 60 + 15) * 60_000; // 2d 3h 15m
  assert.equal(formatDuration(ms), '2d 3h');
});

test('a negative duration (defensive) is treated as zero', () => {
  assert.equal(formatDuration(-1), '0m');
});
