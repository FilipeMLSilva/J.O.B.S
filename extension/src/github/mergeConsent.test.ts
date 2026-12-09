// C2 (2026-10-20): "merge only on the person's click" as an architecture rule, not a README. The click can be made in one place; nothing that
// runs without the person (the approval port, autonomous mode, the pipeline, the language-model tools, chat, handoffs) may reach a merge.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { isMergeClick, mergeClickFromUi } from './mergeConsent.js';

const SRC = join(__dirname, '..');
function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.ts$/.test(n) && !/\.test\.ts$/.test(n)) out.push(p);
  }
  return out;
}
const files = walk(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }));

test('C2 only the cockpit panel makes a MergeClick', () => {
  const makers = files.filter((f) => /mergeClickFromUi/.test(f.text)).map((f) => f.rel).sort();
  assert.deepEqual(makers, ['cockpit/panel.ts', 'github/mergeConsent.ts']);
});

test('C2 nothing that runs without the person can reach a merge: approvals, autonomy, lmtools, chat, handoff, devagent, adhoc, live', () => {
  const forbidden = /mergeConsent|mergePr\b|mergeRunner|mergeClickFromUi|MergeControl|'pr', 'merge'/;
  const offenders = files.filter((f) => /^(autonomy|lmtools|chat|handoff|devagent|adhoc|automations|agentsmd|budget|degraded)\//.test(f.rel) && forbidden.test(f.text)).map((f) => f.rel);
  assert.deepEqual(offenders, []);
});

test('C2 who may name `gh pr merge` at all: the allow-list and the Gh wrapper only', () => {
  const namers = files.filter((f) => /'pr', 'merge'|gh pr merge/.test(f.text) && !/^\/\//.test(f.text)).map((f) => f.rel);
  for (const n of namers) assert.ok(['live/allowList.ts', 'github/gh.ts', 'github/mergeConsent.ts', 'cockpit/mergeControl.ts', 'live/adapters.ts', 'adhoc/pullRequests.ts', 'expose/core.ts'].includes(n) || /^devagent\//.test(n), `${n} names gh pr merge`);
});

test('C2 a click is a branded object: a copy or a literal is not one', () => {
  const c = mergeClickFromUi({ repo: 'h/o/r', number: 1, headSha: 'a'.repeat(40) }, 1);
  assert.equal(isMergeClick(c), true);
  assert.equal(isMergeClick({ ...c }), false);
  assert.equal(isMergeClick(JSON.parse(JSON.stringify(c))), false);
  assert.equal(isMergeClick(undefined), false);
  assert.throws(() => {
    'use strict';
    (c as { number: number }).number = 2;
  });
});
