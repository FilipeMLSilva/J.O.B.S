// The estimate line shows on Address comments, Fix the checks and Touch-up (my pull request's actions), and on PO mode's own Refine (research)
// surface, not only on Start, Triage, Review and Refine. The kind is chosen from the row's state; the line is the same mechanical one (code, recorded actuals).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { demoSurface, DEMO_DETAILS } from '../po/cockpit/demo.js';
import { readinessView } from '../po/cockpit/readinessView.js';
import { renderPoFocus } from '../po/cockpit/render.js';
import { ownPrActionKind } from './ownPrAction.js';
import { ACTION_KINDS } from './spend.js';
import { assertWired } from '../testWired.js';

void demoSurface;

test('M5c: my pull request names the action it offers: comments or changes -> address, failed pipelines -> checks, anything else -> touch-up', () => {
  for (const s of ['comments-to-address', 'changes-requested']) assert.equal(ownPrActionKind(s), 'address', s);
  assert.equal(ownPrActionKind('ci-failed'), 'checks');
  for (const s of ['pipelines-passed', 'waiting-on-reviews', 'waiting-on-ci', 'draft-running', 'ready-to-merge']) assert.equal(ownPrActionKind(s), 'touchup', s);
  for (const s of ['comments-to-address', 'ci-failed', 'pipelines-passed']) assert.ok(ACTION_KINDS.includes(ownPrActionKind(s)), `${s} gives a kind the ledger records`);
});

const item = { id: 'needs-you:SHOP-41', group: 'needs-you', kind: 'developer-question', key: 'SHOP-41', project: 'SHOP', title: 't', pill: 'Answer', tone: 'yellow', detail: 'd', priority: 1, since: 1, updatedAt: 1 } as never;
const readiness = (research: 'run' | 'rerun' | 'running') => readinessView({ ready: false, openBlockers: [], lines: [{ id: 'research', label: 'Research done on the current text', state: 'open', detail: 'Research has not run.' }] }, { research });

test("M5c: PO mode's own Refine surface shows the estimate line under the header, in the estimate's own colour, while research can still be started; not while it runs", () => {
  const base = DEMO_DETAILS['BILL-14']!();
  const estimate = { text: 'Estimate $2.10 · 5% of the $41.20 left', tone: 'green', title: 'From past refines' };
  const html = renderPoFocus({ item, detail: { ...base, readiness: readiness('run') }, tab: 'activity', options: [], estimate });
  assert.match(html, /<p class="startnote est tone-green" role="status" title="From past refines">Estimate \$2\.10 · 5% of the \$41\.20 left<\/p>/);
  const red = renderPoFocus({ item, detail: { ...base, readiness: readiness('rerun') }, tab: 'activity', options: [], estimate: { ...estimate, tone: 'red' } });
  assert.match(red, /startnote est tone-red/);
  assert.doesNotMatch(renderPoFocus({ item, detail: { ...base, readiness: readiness('running') }, tab: 'activity', options: [], estimate }), /startnote est/, 'research is already running: nothing to estimate');
  assert.doesNotMatch(renderPoFocus({ item, detail: { ...base, readiness: readiness('run') }, tab: 'activity', options: [] }), /startnote est/, 'no hub, no line');
  assert.doesNotMatch(renderPoFocus({ item, detail: base, tab: 'activity', options: [], estimate }), /startnote est/, 'no readiness read, no research button, no line');
});

test("M5c: the cockpit's estimate for my pull request goes through ownPrActionKind (a structure check: the line cannot silently fall back to Review's)", async () => {
  const { readFileSync } = await import('node:fs');
  const panel = readFileSync('src/cockpit/panel.ts', 'utf8');
  assertWired(panel, ['estimateLine', 'ownPrActionKind']);
});
