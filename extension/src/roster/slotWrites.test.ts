// The writes behind the Agents screen (roster/slotWrites.ts): an unknown or prototype-named repo writes nothing; the legacy development agent
// (`entry.agent`, no `slots.development.agent`) is listed, cleared by Reset alone, and cleared when a slot agent is written.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMap, serializeMap, type RosterMap } from './map.js';
import { clearLegacyAgent, clearRepoPick, legacyDevAgent, setRepoPick } from './slotWrites.js';
import { resolveSlots } from './slots.js';
import { FALLBACK_AGENT } from './agents.js';

const NOW = '2026-11-23T10:00:00Z';
const entry = (over: Record<string, unknown> = {}) => ({ agent: 'lean-planner', source: 'yours' as const, signature: 'sig', mappedAt: NOW, ...over });
const map = (e: Record<string, unknown> = {}): RosterMap => ({ version: 1, repos: { 'acme/app': entry(e) } });

test('a repo the map does not hold (unknown, __proto__, constructor) writes nothing', () => {
  const m = map();
  const before = serializeMap(m);
  for (const repo of ['acme/other', '__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.equal(setRepoPick(m, repo, 'docs', 'agent', 'x'), m, `${repo}: set returns the same map`);
    assert.equal(clearRepoPick(m, repo, 'docs'), m, `${repo}: clear returns the same map`);
    assert.equal(clearLegacyAgent(m, repo), m);
  }
  assert.equal(serializeMap(m), before);
  assert.equal(Object.hasOwn(m.repos, 'other'), false);
  assert.equal(({} as Record<string, unknown>).docs, undefined, 'nothing leaked onto Object.prototype');
});

test('a slot name that is a prototype key is not read as an existing pick', () => {
  const m = map({ slots: { docs: { agent: 'a' } } });
  assert.equal(clearRepoPick(m, 'acme/app', 'constructor'), m);
  assert.equal(clearRepoPick(m, 'acme/app', '__proto__'), m);
});

test('the legacy development agent: listed only without a slot agent and without a J.O.B.S fallback', () => {
  assert.equal(legacyDevAgent(map().repos['acme/app']), 'lean-planner');
  assert.equal(legacyDevAgent(map({ slots: { development: { model: 'm' } } }).repos['acme/app']), 'lean-planner', 'a model-only slot leaves the legacy agent');
  assert.equal(legacyDevAgent(map({ slots: { development: { agent: 'x' } } }).repos['acme/app']), undefined);
  assert.equal(legacyDevAgent(map({ fallback: true }).repos['acme/app']), undefined);
  assert.equal(legacyDevAgent(undefined), undefined);
});

test('Reset on the legacy row clears entry.agent only: the entry stays valid, nothing else changes, and the resolver no longer sees the old agent', () => {
  const m = map({ slots: { development: { model: 'm' }, docs: { agent: 'd' } } });
  const after = clearRepoPick(m, 'acme/app', 'development');
  const e = after.repos['acme/app']!;
  assert.equal(legacyDevAgent(e), undefined);
  assert.deepEqual([e.agent, e.fallback, e.signature, e.mappedAt], [FALLBACK_AGENT, true, 'sig', NOW]);
  assert.deepEqual(e.slots, { development: { model: 'm' }, docs: { agent: 'd' } }, 'the slot picks are kept');
  assert.equal(parseMap(serializeMap(after)).warning, undefined, 'the entry survives a save and load (agent is required)');
  assert.equal(resolveSlots({ repo: 'acme/app', all: {}, map: after, agents: ['lean-planner'], models: undefined }).development.agent, FALLBACK_AGENT);
});

test('writing a repo slots.development.agent also clears entry.agent, so a later Reset cannot bring the old value back', () => {
  const m = map();
  const set = setRepoPick(m, 'acme/app', 'development', 'agent', 'strict-reviewer');
  const e = set.repos['acme/app']!;
  assert.deepEqual(e.slots, { development: { agent: 'strict-reviewer' } });
  assert.equal(e.agent, FALLBACK_AGENT);
  assert.equal(e.fallback, true);
  const reset = clearRepoPick(set, 'acme/app', 'development');
  assert.equal(reset.repos['acme/app']!.slots, undefined);
  assert.equal(resolveSlots({ repo: 'acme/app', all: {}, map: reset, agents: ['lean-planner'], models: undefined }).development.agentFrom, 'default', 'the old lean-planner does not come back');
  // Default on the legacy agent clears it too (otherwise the row would stay)
  const dflt = setRepoPick(m, 'acme/app', 'development', 'agent', 'Default');
  assert.equal(legacyDevAgent(dflt.repos['acme/app']), undefined);
  // the model edit leaves the legacy agent alone
  assert.equal(legacyDevAgent(setRepoPick(m, 'acme/app', 'development', 'model', 'm').repos['acme/app']), 'lean-planner');
  // another slot's agent does not touch it
  assert.equal(setRepoPick(m, 'acme/app', 'docs', 'agent', 'x').repos['acme/app']!.agent, 'lean-planner');
});
