// Tech debt T7: the status bar and Home read the chat that last took a turn, not the window's base session (the vscode-free registry).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextReadout, ItemSessions } from './itemSessions.js';

test('T7 without a factory there are no item sessions, and the readout is the base session', () => {
  const reg = new ItemSessions<string>();
  assert.equal(reg.get('A'), undefined);
  assert.equal(reg.active('BASE'), 'BASE');
  assert.equal(reg.active(undefined), undefined);
});

test('T7 after itemSession("A") then itemSession("B") the readout reads B; going back to A reads A; the base is never read again', () => {
  const reg = new ItemSessions<string>();
  reg.setFactory((k) => `session-${k}`);
  assert.equal(reg.active('BASE'), 'BASE', 'before any chat has taken a turn');
  reg.get('A');
  assert.equal(reg.active('BASE'), 'session-A');
  reg.get('B');
  assert.equal(reg.active('BASE'), 'session-B');
  reg.get('A');
  assert.equal(reg.active('BASE'), 'session-A');
});

test('T7 one session per key, made once; the redraw hook fires only when the active chat CHANGES', () => {
  const made: string[] = [];
  const redraws: string[] = [];
  const reg = new ItemSessions<{ k: string }>((s) => redraws.push(s.k));
  reg.setFactory((k) => (made.push(k), { k }));
  const a1 = reg.get('A');
  const a2 = reg.get('A');
  assert.equal(a1, a2);
  reg.get('B');
  reg.get('B');
  reg.get('A');
  assert.deepEqual(made, ['A', 'B']);
  assert.deepEqual(redraws, ['A', 'B', 'A']);
});

test('T7 contextReadout is a plain snapshot of the session it is given (credits known or not)', () => {
  const fake = (credits: { usedToday: number; capDay: number } | undefined) => ({ readout: () => ({ contextTokens: 41, capTokens: 100, pct: 41, credits, inFlight: 2 }) }) as never;
  const a = contextReadout(fake({ usedToday: 12, capDay: 140 }));
  assert.deepEqual(a, { contextTokens: 41, capTokens: 100, pct: 41, creditsAvailable: true, creditsToday: 12, creditsCapDay: 140, inFlight: 2 });
  assert.equal(contextReadout(fake(undefined)).creditsAvailable, false);
});
