// The SLA card: Board A's words and numbers from the task_sla clocks.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clockLabel, slaCard } from './slaCard.js';
import type { ItsmSla } from './types.js';

const NOW = new Date(2026, 10, 16, 14, 30).getTime();
const at = (h: number, m: number): number => new Date(2026, 10, 16, h, m).getTime();
const resolution = (o: Partial<ItsmSla> = {}): ItsmSla => ({ name: 'Resolution 4h', percentage: 82, breached: false, plannedEnd: at(15, 8), stage: 'in_progress', ...o });
const response: ItsmSla = { name: 'Response 30m', percentage: 100, breached: false, plannedEnd: at(12, 10), endedAt: at(11, 52), stage: 'achieved' };

test('Board A: Resolution, 82% · 38 min left · due 15:08, red, the response clock muted', () => {
  const c = slaCard([resolution(), response], NOW)!;
  assert.equal(c.name, 'Resolution');
  assert.equal(c.line, '82% · 38 min left · due 15:08');
  assert.equal(c.tone, 'red');
  assert.equal(c.width, 82);
  assert.deepEqual(c.ticks, [50, 75]);
  assert.equal(c.response, 'Response met at 11:52');
  assert.match(c.rule, /Yellow from 50%, red from 75% or breached\. On hold pauses it\./);
});

test('the tone follows 50 / 75 / breached, and a paused clock is grey', () => {
  assert.equal(slaCard([resolution({ percentage: 30 })], NOW)!.tone, 'grey');
  assert.equal(slaCard([resolution({ percentage: 50 })], NOW)!.tone, 'yellow');
  assert.equal(slaCard([resolution({ percentage: 75 })], NOW)!.tone, 'red');
  const b = slaCard([resolution({ percentage: 120, breached: true, plannedEnd: at(14, 18) })], NOW)!;
  assert.equal(b.tone, 'red');
  assert.equal(b.line, '120% · Breached 12 min ago · was due 14:18');
  assert.equal(b.width, 100, 'the track never runs past its end');
  const p = slaCard([resolution({ stage: 'paused' })], NOW)!;
  assert.equal(p.tone, 'grey');
  assert.equal(p.line, '82% · SLA paused');
});

test('the most advanced live clock binds, and a ticket with no clock has no card', () => {
  const running: ItsmSla = { name: 'Response 30m', percentage: 40, breached: false, plannedEnd: at(15, 0), stage: 'in_progress' };
  const c = slaCard([resolution({ percentage: 20 }), running], NOW)!;
  assert.equal(c.name, 'Response', 'the clock furthest along binds');
  assert.equal(slaCard([], NOW), undefined);
  assert.equal(slaCard([{ ...resolution(), stage: 'cancelled' }], NOW), undefined);
});

test('a time on another day carries its date', () => {
  assert.match(clockLabel(new Date(2026, 10, 17, 9, 30).getTime(), NOW), /^17 Nov 09:30$/);
});
