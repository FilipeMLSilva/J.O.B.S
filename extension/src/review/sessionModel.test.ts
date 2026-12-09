// Item 3: the PR review session's model comes from Review's step pick; a model that cannot use tools falls back by the same-family rule, announced.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAllPicks, resolveSlots } from '../roster/slots.js';
import { chooseSessionModel, type SessionCandidate } from './sessionModel.js';

const LIST: SessionCandidate[] = [
  { id: 'claude-opus-5.5', name: 'Claude Opus 5.5', family: 'claude-opus-5.5', tools: true },
  { id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', family: 'claude-sonnet-5.5', tools: false },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', family: 'claude-sonnet-5', tools: true },
  { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', family: 'claude-sonnet-4.5', tools: true },
  { id: 'gpt-x', name: 'GPT X', family: 'gpt-x', tools: false },
];
const own = LIST[0]!;
// the pick as the Agents screen stores it, read the way the host reads it (settings -> resolveSlots), not a hand-built string
const pickOf = (model: string | undefined): string | undefined => {
  const r = resolveSlots({ all: parseAllPicks(model ? { review: { model } } : {}), map: { version: 1, repos: {} }, agents: undefined }).review;
  return r.modelFrom !== 'default' ? r.model : undefined;
};

test('Default: the person\'s own Copilot pick, as in 2.5.0, nothing said', () => {
  assert.deepEqual(chooseSessionModel({ wanted: pickOf(undefined), models: LIST, current: own }), { id: 'claude-opus-5.5', lines: [] });
});

test('a named Review model that can use tools is the session model', () => {
  assert.deepEqual(chooseSessionModel({ wanted: pickOf('Claude Sonnet 4.5'), models: LIST, current: own }), { id: 'claude-sonnet-4.5', lines: [] });
});

test('a named model without tool calling falls back to the newest older model of its family, and says so', () => {
  const c = chooseSessionModel({ wanted: pickOf('claude-sonnet-5.5'), models: LIST, current: own });
  assert.equal(c.id, 'claude-sonnet-5');
  assert.equal(c.lines.length, 1);
  assert.match(c.lines[0]!, /Claude Sonnet 5\.5 cannot use tools, so Claude Sonnet 5 .*newest older model of its family/);
});

test('no tool-capable model in the family: the person\'s own pick, announced', () => {
  const c = chooseSessionModel({ wanted: pickOf('gpt-x'), models: LIST, current: own });
  assert.equal(c.id, 'claude-opus-5.5');
  assert.match(c.lines[0]!, /GPT X cannot use tools and no older model of its family can/);
});

test('a pick Copilot no longer offers is said, and the own pick is used', () => {
  const c = chooseSessionModel({ wanted: pickOf('claude-haiku-9'), models: LIST, current: own });
  assert.equal(c.id, 'claude-opus-5.5');
  assert.match(c.lines[0]!, /claude-haiku-9 is not a model Copilot offers now/);
});

test('the own pick cannot use tools either: its older tool-capable sibling, or no model at all (the session fails closed)', () => {
  const a = chooseSessionModel({ wanted: undefined, models: LIST, current: LIST[1]! });
  assert.equal(a.id, 'claude-sonnet-5');
  assert.match(a.lines[0]!, /cannot use tools/);
  const b = chooseSessionModel({ wanted: undefined, models: LIST, current: LIST[4]! });
  assert.equal(b.id, undefined);
  assert.match(b.lines[0]!, /the session did not run/);
  assert.equal(chooseSessionModel({ wanted: undefined, models: [], current: undefined }).id, undefined);
});

test('a model whose tool support the list does not state is accepted (it cannot be judged)', () => {
  const { tools: _t, ...bare } = own;
  assert.equal(chooseSessionModel({ wanted: undefined, models: [bare], current: bare }).id, 'claude-opus-5.5');
});
