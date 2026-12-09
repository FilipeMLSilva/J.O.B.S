// Finish (B2.1, B2.5): the researched answer in the quick reply, Tag Refine by Devs first when research cannot settle a technical question, and the reason research found for a
// story that moved back. Both ways each.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLACES, type Finding, type RunSnapshot } from '../../research/po/types.js';
import { demoSurface } from './demo.js';
import { researchedAnswer } from './draftAnswer.js';
import { renderMovedBack } from './render.js';

const finding = (over: Partial<Finding> = {}): Finding => ({ id: 'contradiction:ab', kind: 'contradiction', severity: 'blocker', title: 'Returns window differs', meaning: 'Returns are 14 days in the product, not 30.', evidence: [{ kind: 'code', path: 'src/returns.ts', line: 12, quote: 'DAYS = 14' }], confidence: 'settled', by: 'model', ...over });
const snap = (over: Partial<RunSnapshot> = {}): RunSnapshot => ({ ticket: 'BILL-14', status: 'done', partial: false, looking: [], rows: PLACES.map((place) => ({ place, state: 'done', result: 'ok', blocks: 1 })), evidence: [], evidenceCount: 0, findings: [], dropped: { unsupported: 0, stale: 0, reasons: [] }, sourcesRead: [], sourcesLine: '', notes: [], modelCalls: { planned: 1, used: 1 }, startedAt: 1, ...over });

test('the draft is the findings in plain words (the meaning, never a file name); partial says so; nothing found drafts nothing', () => {
  const a = researchedAnswer(snap({ findings: [finding(), finding({ id: 'b', severity: 'note', kind: 'scope', meaning: 'The payments team owns refunds.', evidence: [] })] }));
  assert.equal(a.text, 'From the code, its history and the docs:\n- Returns are 14 days in the product, not 30.\n- The payments team owns refunds.');
  assert.doesNotMatch(a.text, /src\/returns|DAYS/);
  assert.equal(a.settled, true);
  assert.equal(a.partial, false);
  const p = researchedAnswer(snap({ status: 'stopped', partial: true, findings: [finding()] }));
  assert.match(p.text, /^\[Partial: research did not read every place\.\] /);
  assert.equal(researchedAnswer(snap({ status: 'running' })).text, '', 'nothing to say while it has found nothing');
  assert.equal(researchedAnswer(snap({ status: 'running' })).running, true);
  assert.equal(researchedAnswer(snap()).text, '');
  assert.equal(researchedAnswer(snap({ findings: [finding()] }), new Set(['contradiction:ab'])).text, '', 'an overruled finding is not in the answer');
});

test('settled needs a finding research settled: an inconclusive one is drafted with "a developer should confirm" and does not count', () => {
  const a = researchedAnswer(snap({ findings: [finding({ confidence: 'inconclusive' })] }));
  assert.equal(a.settled, false);
  assert.match(a.text, /not settled by research: a developer should confirm/);
});

test('a developer question: the draft is in the reply box; settled keeps Reply as it was; unsettled puts Tag Refine by Devs FIRST and says why (the PO is not asked to guess)', () => {
  const settled = demoSurface({ answer: () => researchedAnswer(snap({ findings: [finding()] })) });
  settled.surface.select('needs-you:BILL-14');
  const open = settled.surface.options({ id: 'needs-you:BILL-14', group: 'needs-you', kind: 'developer-question', key: 'BILL-14', project: 'BILL', title: 't', pill: 'Reply', tone: 'yellow', detail: 'd', priority: 1, since: 1, updatedAt: 1 }, researchedAnswer(snap({ findings: [finding()] })));
  assert.equal(open[0]!.id, 'quickReply');
  assert.equal(open.some((o) => o.id === 'tagRefineByDevs'), false);
  const item = { id: 'needs-you:BILL-14', group: 'needs-you' as const, kind: 'developer-question' as const, key: 'BILL-14', project: 'BILL', title: 't', pill: 'Reply' as const, tone: 'yellow' as const, detail: 'd', priority: 1, since: 1, updatedAt: 1 };
  const unsettled = settled.surface.options(item, researchedAnswer(snap({ findings: [] })));
  assert.equal(unsettled[0]!.id, 'tagRefineByDevs');
  assert.equal(unsettled[0]!.action, 'tagRefineByDevs');
  const going = settled.surface.options(item, researchedAnswer(snap({ status: 'running' })));
  assert.notEqual(going[0]!.id, 'tagRefineByDevs', 'while it runs nothing is decided yet');
});

test('The card offers the drafted answer as its recommended option, shown as it will be posted (never sent by itself; own words go to the chat)', async () => {
  const d = demoSurface({ answer: () => researchedAnswer(snap({ findings: [finding()] })) });
  d.surface.select('needs-you:BILL-14');
  await new Promise((r) => setTimeout(r, 0));
  const html = d.surface.focusHtml();
  assert.doesNotMatch(html, /<textarea[^>]*id="po-reply"/);
  assert.match(html, /<input type="radio"[^>]*data-opt-act="po-option" data-opt-data="quickReply"[^>]*data-opt-text="From the code, its history and the docs:\n- Returns are 14 days in the product, not 30\."[^>]*data-label="Post the drafted answer" data-rec="1" checked>/);
  assert.match(html, /data-act="choice-apply">Apply</);
});

test('a story that moved back with no reason: the Why row is the reason research found; a reason someone wrote always wins; nothing found is said', () => {
  const m = { by: 'Dev', from: 'Ready', to: 'Refining', at: 1, kind: 'status', fromStage: 'readyForCheck' } as never;
  assert.match(renderMovedBack(m, 100_000, 'The PR was reverted after checkout broke (from research)'), /Why<\/span><span class="rt">The PR was reverted/);
  assert.match(renderMovedBack(m, 100_000), /No reason given/);
  const withReason = { ...(m as object), reason: { kind: 'comment', text: 'Needs a design', by: 'Dev' } } as never;
  assert.match(renderMovedBack(withReason, 100_000, 'research says something else'), /Dev wrote: “Needs a design”/);
  assert.equal(researchedAnswer(snap()).why, 'Research found nothing that explains it.');
  assert.equal(researchedAnswer(snap({ findings: [finding()] })).why, 'Returns are 14 days in the product, not 30. (from research)');
});
