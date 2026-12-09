// the design notes F1: one registry, read at call time, the same defaults as the Rust twin.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_MCP_TIMEOUTS } from '../wizard/mcpStages.js';
import { describeTunables, setTunableSource, tunable, TUNABLES } from './tunables.js';

test('keys are unique, documented and in range', () => {
  const seen = new Set<string>();
  for (const t of TUNABLES) {
    assert.ok(!seen.has(t.key), t.key);
    seen.add(t.key);
    assert.ok(t.doc.length > 10, `${t.key} needs a doc line`);
    assert.ok(t.min <= t.default && t.default <= t.max, `${t.key} default outside its range`);
  }
});

test('a value is read at call time: a source installed later applies to the next call, and a broken or absurd one never breaks the call', () => {
  try {
    assert.equal(tunable('retry.gh.attempts'), 3);
    setTunableSource((k) => (k === 'retry.gh.attempts' ? 5 : undefined));
    assert.equal(tunable('retry.gh.attempts'), 5);
    assert.equal(DEFAULT_MCP_TIMEOUTS.callMs, 20_000);
    setTunableSource((k) => (k === 'mcp.callMs' ? 45_000 : k === 'retry.gh.attempts' ? 9999 : undefined));
    assert.equal(DEFAULT_MCP_TIMEOUTS.callMs, 45_000, 'the MCP defaults follow the registry live');
    assert.equal(tunable('retry.gh.attempts'), 10, 'clamped to the range');
    setTunableSource(() => {
      throw new Error('boom');
    });
    assert.equal(tunable('retry.gh.attempts'), 3);
    assert.ok(describeTunables().every((d) => !d.overridden));
  } finally {
    setTunableSource(undefined);
  }
});

test('a key that exists in both languages has the same default in the Rust registry', () => {
  const rust = readFileSync(join(__dirname, '..', '..', '..', 'jobs-resilience', 'src', 'tunables.rs'), 'utf8');
  const rows = [...rust.matchAll(/key: "([^"]+)", default: ([\d_]+)/g)].map((m) => [m[1]!, Number(m[2]!.replace(/_/g, ''))] as const);
  assert.ok(rows.length >= 4);
  const shared = rows.filter(([k]) => TUNABLES.some((t) => t.key === k));
  assert.ok(shared.length >= 3, 'storage and report keys are shared');
  for (const [k, v] of shared) assert.equal(TUNABLES.find((t) => t.key === k)!.default, v, `${k} differs between the TS and Rust registries`);
});
