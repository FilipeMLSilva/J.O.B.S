// The registry is well formed, every owner file exists, rules default to Enforce and switch to Warn through ONE setting.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { configureHardlines, hardlines, resetHardlines } from './check.js';
import { FLOOR_IDS, HARDLINES, RULE_IDS, hardlineById } from './registry.js';

const SRC = join(__dirname, '..');
const ROOT = join(SRC, '..', '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'extension', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { default?: unknown; items?: { enum?: string[] } }> } } };

test('every hardline has an id, words, owner files that exist, a symbol and sites; ids are unique', () => {
  const seen = new Set<string>();
  for (const h of HARDLINES) {
    assert.ok(!seen.has(h.id), `duplicate ${h.id}`);
    seen.add(h.id);
    assert.ok(h.description.length > 20 && h.symbol && h.owners.length > 0 && h.sites.length > 0, h.id);
    for (const o of h.owners) assert.ok(existsSync(join(SRC, o)) || existsSync(join(ROOT, o)), `${h.id}: owner ${o} does not exist`);
  }
  assert.deepEqual(HARDLINES.filter((h) => h.kind === 'floor').map((h) => h.id), [...FLOOR_IDS]);
  assert.deepEqual(HARDLINES.filter((h) => h.kind === 'rule').map((h) => h.id), [...RULE_IDS]);
});

test('rules: every enforcement site is in its file; each rule defaults to Enforce', () => {
  for (const h of HARDLINES.filter((x) => x.kind === 'rule')) {
    assert.equal(h.mode, 'enforce', h.id);
    for (const s of h.sites) {
      const text = readFileSync(join(SRC, s.file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.ok(text.includes(s.call), `${h.id}: ${s.file} no longer contains ${s.call}`);
    }
  }
});

test('ONE setting: jobs.rules.warn, an empty array by default, listing only rule ids; no per-rule setting exists', () => {
  const props = pkg.contributes.configuration.properties;
  assert.deepEqual(props['jobs.rules.warn']!.default, []);
  assert.deepEqual(props['jobs.rules.warn']!.items!.enum, [...RULE_IDS]);
  assert.deepEqual(Object.keys(props).filter((k) => k.startsWith('jobs.rules.')), ['jobs.rules.warn']);
  assert.deepEqual(props['jobs.aws.allowedWrites']!.default, {});
});

test('check: Enforce by default, Warn only for a listed rule; a warned rule is counted and writes an amber line', () => {
  const lines: string[] = [];
  configureHardlines({ warn: () => ['close-in-flight-safeguard'], trace: (l) => lines.push(l) });
  try {
    assert.equal(hardlines.check('consent-before-jira-write'), 'refuse');
    assert.equal(hardlines.check('close-in-flight-safeguard', 'ABC-1 is in progress'), 'warn');
    assert.equal(hardlines.check('close-in-flight-safeguard'), 'warn');
    assert.equal(hardlines.warnCounts().get('close-in-flight-safeguard'), 2);
    assert.equal(hardlines.warnCounts().get('consent-before-jira-write'), undefined);
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^\[jobs-hardline\] AMBER close-in-flight-safeguard would refuse here but is set to Warn.*ABC-1 is in progress/);
  } finally {
    resetHardlines();
  }
  assert.equal(hardlines.check('close-in-flight-safeguard'), 'refuse', 'reset: back to Enforce');
  assert.ok(hardlineById('aws-allow-list'));
});
