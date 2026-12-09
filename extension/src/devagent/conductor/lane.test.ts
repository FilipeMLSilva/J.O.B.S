// B8b M4: the direct lane. A simple single-repo ticket is a one-sub-plan plan with no fan-out; deterministic triggers escalate it to a planned run.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crossRepoLinks, deriveThresholds, detectTrigger, directEligible, escalation, MIN_RUNS, STARTER_THRESHOLDS } from './lane.js';
import type { StructuredPlan, SubPlan } from '../pipeline/planContract.js';

const T = { timeout: 20_000 };
const starter = deriveThresholds([]);
const calm = { repos: ['acme/app'], files: 3, lines: 40, links: [] as string[] };

test('B8b M4: no trigger for a small change in one repo', T, () => {
  assert.equal(detectTrigger(calm, starter), undefined);
  assert.equal(detectTrigger({ ...calm, files: 8, lines: 400 }, starter), undefined, 'at the threshold is not over it');
});

test('B8b M4: each trigger fires: a second repo, a cross-repo link, files over the threshold, lines over the threshold', T, () => {
  const second = detectTrigger({ ...calm, repos: ['acme/app', 'acme/api'] }, starter);
  assert.equal(second?.kind, 'second-repo');
  assert.match(second!.text, /a second repository was touched: acme\/api/);
  const link = detectTrigger({ ...calm, links: ['https://ghe.example.test/acme/other/pull/4'] }, starter);
  assert.equal(link?.kind, 'cross-repo-link');
  assert.match(link!.text, /acme\/other/);
  const files = detectTrigger({ ...calm, files: 9 }, starter);
  assert.equal(files?.kind, 'files');
  assert.match(files!.text, /9 files changed, over 8/);
  const lines = detectTrigger({ ...calm, lines: 401 }, starter);
  assert.equal(lines?.kind, 'lines');
  assert.match(lines!.text, /401 lines changed, over 400/);
});

test('B8b M4: cross-repo links are found in the ticket text, in other repos only', T, () => {
  const text = 'See https://ghe.example.test/acme/app/pull/3 and https://ghe.example.test/acme/billing/issues/9 and github.com/acme/billing/blob/main/x.ts.';
  assert.deepEqual(crossRepoLinks(text, 'acme/app'), ['acme/billing']);
  assert.deepEqual(crossRepoLinks('no links, just words about acme/app', 'acme/app'), []);
});

test('B8b M4: thresholds are the starter values, labelled, until there are enough past runs', T, () => {
  assert.equal(STARTER_THRESHOLDS.files, 8);
  assert.equal(STARTER_THRESHOLDS.lines, 400);
  assert.deepEqual([starter.files, starter.lines], [8, 400]);
  assert.match(starter.filesLabel, /not enough runs yet, starter value/);
  assert.match(starter.linesLabel, /not enough runs yet, starter value/);
  const few = deriveThresholds(Array.from({ length: MIN_RUNS - 1 }, () => ({ files: 20, lines: 900 })));
  assert.deepEqual([few.files, few.lines], [8, 400], 'one run short of enough: still the starter');
});

test('B8b M4: with enough past runs the thresholds are derived (90th percentile, nearest rank) and say so', T, () => {
  const past = Array.from({ length: 20 }, (_, i) => ({ files: i + 1, lines: (i + 1) * 10 }));
  const d = deriveThresholds(past);
  assert.deepEqual([d.files, d.lines], [18, 180]);
  assert.match(d.filesLabel, /derived from 20 past runs/);
  assert.doesNotMatch(d.filesLabel, /starter/);
  // and the derived value really is what the trigger uses
  assert.equal(detectTrigger({ ...calm, files: 18 }, d), undefined);
  assert.equal(detectTrigger({ ...calm, files: 19 }, d)?.kind, 'files');
  assert.match(detectTrigger({ ...calm, files: 19 }, d)!.text, /over 18/);
  assert.equal(deriveThresholds(Array.from({ length: 12 }, () => ({ files: 0, lines: 0 }))).files, 1, 'never below 1');
});

test('B8b M4: escalation says "Lane: Planned, was Direct", names the trigger on a tray line, and hands the Planner the state so far', T, () => {
  const e = escalation({ kind: 'files', text: '9 files changed, over 8' }, ['src/a.ts', 'src/b.ts']);
  assert.equal(e.activity, 'Lane: Planned, was Direct (9 files changed, over 8)');
  assert.equal(e.tray, 'Lane: Planned, was Direct: 9 files changed, over 8');
  assert.match(e.instructions, /9 files changed, over 8/);
  assert.match(e.instructions, /src\/a\.ts/);
});

const sub = (id: string, repo?: string): SubPlan => ({ id, ...(repo ? { repo } : {}), dependsOn: [], agent: 'Default', model: 'Default', items: [], capabilities: [], criteria: [1] });
const plan = (over: Partial<StructuredPlan> = {}): StructuredPlan => ({ plan: 'p', items: [{ id: 'a', files: [{ path: 'x.ts' }], criterion: 1 }], criteriaMapping: [], capabilities: [], risks: [], ...over });

test('B8b M4: a ticket is Direct only when it is one sub-plan in one repo with no cross-repo link', T, () => {
  assert.equal(directEligible({ plan: plan(), ticketText: 'Fix the label', repo: 'acme/app', enabled: true }), true);
  assert.equal(directEligible({ plan: plan(), ticketText: 'Fix the label', repo: 'acme/app', enabled: false }), false, 'switched off');
  assert.equal(directEligible({ plan: plan({ subPlans: [sub('a'), sub('b')] }), ticketText: '', repo: 'acme/app', enabled: true }), false, 'two sub-plans');
  assert.equal(directEligible({ plan: plan({ subPlans: [sub('a')] }), ticketText: '', repo: 'acme/app', enabled: true }), true, 'one sub-plan');
  assert.equal(directEligible({ plan: plan({ items: [{ id: 'a', files: [{ path: 'x.ts', repo: 'acme/app' }, { path: 'y.ts', repo: 'acme/api' }], criterion: 1 }] }), ticketText: '', repo: 'acme/app', enabled: true }), false, 'plans files in two repos');
  assert.equal(directEligible({ plan: plan(), ticketText: 'needs https://h.test/acme/billing/pull/2', repo: 'acme/app', enabled: true }), false, 'a cross-repo link');
});
