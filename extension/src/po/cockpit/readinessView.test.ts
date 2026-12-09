// finish: the panel's research mapping and buttons. The run as the panel draws it (places, "now in", partial, notes, dropped, findings only when done), the Definition of Ready list
// (each open line with its way to close it, no score), the header button per state, Overrule / Accept fix on a finding, the Create bar's Research step, and the clicks: each is ONE registry call,
// a reason is required before anything is recorded, and an Overrule of a blocker asks first and tags Refine by Devs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PoResearchPort } from '../actions/types.js';
import { PLACES, type Finding, type RunSnapshot } from '../../research/po/types.js';
import { CREATE_STEPS, createStage, blankDraft } from '../create/model.js';
import { demoSurface, DEMO_DETAILS } from './demo.js';
import { findingActions, readinessView, renderReadiness, researchHeaderButton } from './readinessView.js';
import { endedWords, findingCard, researchPatch } from './researchView.js';
import { renderPoFocus } from './render.js';

const finding = (over: Partial<Finding> = {}): Finding => ({ id: 'contradiction:ab', kind: 'contradiction', severity: 'blocker', title: 'Returns window differs', meaning: 'The ticket says 30 days.', evidence: [{ kind: 'code', path: 'src/returns.ts', line: 12, quote: 'DAYS = 14' }], confidence: 'settled', by: 'model', ...over });
const snap = (over: Partial<RunSnapshot> = {}): RunSnapshot => ({ ticket: 'SHOP-41', status: 'done', partial: false, looking: ['what the code says'], rows: PLACES.map((place) => ({ place, state: 'done', result: `${place} found 1`, blocks: 1 })), evidence: [{ n: 1, citation: 'src/returns.ts:12', text: 'x' }], evidenceCount: 1, findings: [], dropped: { unsupported: 0, stale: 0, reasons: [] }, sourcesRead: ['src/returns.ts:12'], sourcesLine: '1 file', notes: [], modelCalls: { planned: 1, used: 1 }, startedAt: 1, ...over });

test('the run as the panel draws it: rows with state dots, "now in <place>, k of n", findings only once it is done', () => {
  const running = researchPatch(snap({ status: 'running', now: { place: 'confluence', k: 4, n: 5 }, rows: PLACES.map((place, i) => ({ place, state: i < 3 ? 'done' : i === 3 ? 'reading' : 'next', result: i === 3 ? '' : 'ok', blocks: 1 })), findings: [finding()] }));
  assert.equal(running.research!.running, true);
  assert.match(running.research!.where, /now in Confluence, 4 of 5 places/);
  assert.deepEqual(running.research!.places.map((p) => p.state), ['done', 'done', 'done', 'now', 'next']);
  assert.equal(running.research!.findings, undefined, 'no finding is shown while the run is going');
  assert.match(running.impact!, /Until this finishes/);
  const done = researchPatch(snap({ findings: [finding()] }));
  assert.equal(done.research!.running, false);
  assert.equal(done.research!.findings!.length, 1);
  assert.match(done.impact!, /1 finding, 1 of them blocking/);
});

test('partial, notes and dropped citations are said in words; a failed place is a red dot with its reason', () => {
  const p = researchPatch(snap({ status: 'stopped', partial: true, stoppedBecause: 'Stopped by you.', notes: ['Confluence is not connected. Run "J.O.B.S: Set Confluence token" to include it.'], dropped: { unsupported: 2, stale: 1, reasons: [] }, rows: PLACES.map((place) => ({ place, state: place === 'confluence' ? 'failed' : 'done', result: place === 'confluence' ? 'Set Confluence token: not connected' : 'ok', blocks: 0 })) }));
  assert.equal(p.research!.partial, 'Stopped by you.');
  assert.match(p.research!.notes![0]!, /Set Confluence token/);
  assert.match(p.research!.droppedLine!, /2 possible findings were left out because their citations could not be checked, and 1 because it rested only on a document a newer decision replaced/);
  assert.equal(p.research!.places.find((x) => x.label === 'Confluence')!.state, 'failed');
});

test('an overruled finding carries who and why; Accept fix only on a DRAFT and only for a criterion or an edge case, never the intent', () => {
  const o = { findingId: 'contradiction:ab', reason: 'Legal agreed.', by: 'Pat', at: 1, severity: 'blocker' as const, title: 't' };
  assert.deepEqual(findingCard(finding(), o).overruled, { by: 'Pat', reason: 'Legal agreed.' });
  assert.equal(findingCard(finding()).overruled, undefined);
  const acc = finding({ fix: { field: 'acc', text: 'A refund shows in the order within 14 days.' } });
  assert.equal(findingCard(acc, undefined, true).fixAcceptable, true);
  assert.equal(findingCard(acc, undefined, false).fixAcceptable, undefined, 'a ticket already in Jira: no one-click edit');
  assert.equal(findingCard(finding({ fix: { field: 'what', text: 'Say it differently' } }), undefined, true).fixAcceptable, undefined, 'the intent is never accepted by a click on a finding');
});

test('the Definition of Ready is a list: a dot and words per line, each open line with its way to close it, no number', () => {
  const v = readinessView(
    { ready: false, openBlockers: [], lines: [{ id: 'intent', label: 'What and Why confirmed by you', state: 'ok', detail: 'You confirmed them.' }, { id: 'research', label: 'Research done on the current text', state: 'open', detail: 'Research has not run.' }, { id: 'blockers', label: 'No open blocker', state: 'open', detail: '1 blocker: Returns window differs.' }] },
    { research: 'run' },
  );
  const html = renderReadiness(v);
  assert.match(html, /Not ready yet: 2 lines are open\./);
  assert.match(html, /data-dor-line="research" data-state="open"/);
  assert.match(html, /data-act="po-research" data-data="run"/);
  assert.match(html, /data-act="po-research" data-data="skip"[^>]*>Skip research</, 'Skip research is one click');
  assert.doesNotMatch(html, /data-from="skip-reason"|data-po-field="skip-reason"/, 'no reason box for a skip');
  assert.match(html, /data-act="po-tab" data-data="evidence"/);
  assert.doesNotMatch(html, /\d+\s*%|score/i);
  const green = renderReadiness(readinessView({ ready: true, openBlockers: [], lines: [{ id: 'intent', label: 'x', state: 'ok', detail: 'y' }] }, { research: 'rerun' }));
  assert.match(green, /Ready to develop: every line holds\./);
  assert.doesNotMatch(green, /po-research/, 'a green list has nothing to close');
});

test('the header button: Research, Run research again, and off (with its reason) while it runs', () => {
  assert.match(researchHeaderButton('run'), /class="act toned tone-blue oa" data-act="po-research" data-data="run"[^>]*><svg[\s\S]*?<\/svg>Run research</, 'the decision card\'s button, blue with the search mark');
  assert.match(researchHeaderButton('rerun'), /data-data="rerun"[^>]*><svg[\s\S]*?<\/svg>Run research again</);
  const off = researchHeaderButton('running');
  assert.match(off, /disabled/);
  assert.match(off, /keeps working/);
});

test('a finding offers Overrule with a reason box (a blocker says the developers see it and Refine by Devs is added); an overruled one shows the reason instead', () => {
  const blocker = findingActions(findingCard(finding()));
  assert.match(blocker, /data-data="overrule" data-id="contradiction:ab" data-from="ov-contradiction:ab"/);
  assert.match(blocker, /Refine by Devs is added/);
  assert.doesNotMatch(blocker, /Accept fix/);
  const over = findingActions(findingCard(finding(), { findingId: 'contradiction:ab', reason: 'Legal agreed.', by: 'Pat', at: 1, severity: 'blocker', title: 't' }));
  assert.match(over, /Overruled by Pat/);
  assert.match(over, /Legal agreed\./);
  assert.doesNotMatch(over, /data-data="overrule"/, 'it is not offered twice');
  assert.match(findingActions(findingCard(finding({ fix: { field: 'acc', text: 'x' } }), undefined, true)), /data-data="accept-fix"/);
});

test('the focus panel draws the list in its "Ready to develop?" side panel (2.5.4, beside the decision card) and Research on the list\'s own line, not the header; with no readiness read it draws neither (never a "ready" it did not check)', () => {
  const base = DEMO_DETAILS['BILL-14']!();
  const item = { id: 'needs-you:SHOP-41', group: 'needs-you', kind: 'developer-question', key: 'SHOP-41', project: 'SHOP', title: 't', pill: 'Answer', tone: 'yellow', detail: 'd', priority: 1, since: 1, updatedAt: 1 } as never;
  const withList = renderPoFocus({ item, detail: { ...base, readiness: readinessView({ ready: false, openBlockers: [], lines: [{ id: 'research', label: 'Research done on the current text', state: 'open', detail: 'Research has not run.' }] }, { research: 'run' }) }, tab: 'activity', options: [] });
  assert.match(withList, /<aside class="card wb-side cleft" aria-label="What's left"><h2 class="ctitle">What's left<\/h2>/);
  // The header holds Open in chat / Open in Jira; Research is on the list's own line
  assert.doesNotMatch(withList, /<div class="fbtns"><button[^>]*data-data="run"/);
  assert.match(withList, /data-act="po-research" data-data="run"/);
  const without = renderPoFocus({ item, detail: base, tab: 'activity', options: [] });
  assert.doesNotMatch(without, /Ready to develop\?|data-act="po-research"/);
});

test('the Create bar has a Research step before Create; the stage stays on Research until research is done or skipped', () => {
  assert.deepEqual(CREATE_STEPS.slice(-3), ['Details', 'Research', 'Create']);
  const d = blankDraft('Ticket #1', 'SHOP', 1);
  assert.equal(createStage(d), 0);
});

function researchPortFake(): PoResearchPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    start: async (key, o) => (calls.push(`start ${key}${o?.fresh ? ' fresh' : ''}`), { started: true, message: `Researching ${key}.` }),
    answerNow: async () => '',
    stop: async () => '',
    skip: async (key, reason) => (calls.push(`skip ${key}: ${reason}`), 'skipped'),
    overrule: async (key, id, reason, _by, o) => {
      const problem = await o?.before?.(true);
      if (problem) return { ok: false, message: problem, blocker: true };
      calls.push(`overrule ${key} ${id}: ${reason}`);
      return { ok: true, message: 'Overruled.', blocker: true };
    },
  };
}

test('the clicks: each research button is ONE registry call; a skip needs no reason, an overrule with no reason records nothing; an overrule of a blocker asks first and tags Refine by Devs', async () => {
  const fake = researchPortFake();
  const d = demoSurface({ readiness: async () => readinessView({ ready: false, openBlockers: [], lines: [{ id: 'research', label: 'Research done on the current text', state: 'open', detail: 'x' }] }, { research: 'run' }) });
  d.rig.ports.research = fake;
  d.surface.select('needs-you:SHOP-41');
  await new Promise((r) => setTimeout(r, 0));
  await d.surface.handle({ act: 'po-research', data: 'run' });
  await d.surface.handle({ act: 'po-research', data: 'rerun' });
  await d.surface.handle({ act: 'po-research', data: 'skip', text: '  ' });
  const key = fake.calls[0]!.split(' ')[1]!;
  assert.equal(fake.calls.at(-1), `skip ${key}: `, 'a skip with no reason records');
  await d.surface.handle({ act: 'po-research', data: 'overrule', id: 'contradiction:ab', text: '' });
  assert.deepEqual(fake.calls, [`start ${key}`, `start ${key} fresh`, `skip ${key}: `], 'an overrule with no reason, no record');
  assert.match(d.surface.focusHtml(), /Write why this does not hold first\. Nothing was recorded\./);
  await d.surface.handle({ act: 'po-research', data: 'skip', text: 'A copy change.' });
  assert.equal(fake.calls.at(-1), 'skip SHOP-41: A copy change.');
  d.answer.yes = false;
  const before = d.rig.writes.length;
  await d.surface.handle({ act: 'po-research', data: 'overrule', id: 'contradiction:ab', text: 'Legal agreed.' });
  assert.equal(d.rig.writes.length, before, 'a no writes nothing');
  assert.ok(d.asked.some((t) => /Refine by Devs tag is added to SHOP-41/.test(t)), 'the question says the tag is added');
  assert.equal(fake.calls.some((c) => c.startsWith('overrule')), false);
  d.answer.yes = true;
  await d.surface.handle({ act: 'po-research', data: 'overrule', id: 'contradiction:ab', text: 'Legal agreed.' });
  assert.equal(fake.calls.at(-1), 'overrule SHOP-41 contradiction:ab: Legal agreed.');
  assert.equal(d.rig.writes.at(-1)?.op.kind, 'lifecycle', 'the tag went through the ONE writer');
});

test('A run that ended without finishing says how (stopped by the person, the window closed, failed, the model budget); a running or finished one says nothing', () => {
  assert.equal(researchPatch(snap({ status: 'running' })).research!.ended, undefined);
  assert.equal(researchPatch(snap({ status: 'done' })).research!.ended, undefined);
  assert.equal(endedWords(snap({ status: 'answered-now' })), undefined);
  assert.equal(researchPatch(snap({ status: 'stopped', stoppedBecause: 'Stopped. What the fixed checks found is kept; nothing was sent to the model.' })).research!.ended, 'Research stopped. What the fixed checks found is kept; nothing was sent to the model. Run it again or skip it.');
  assert.equal(endedWords(snap({ status: 'stopped', stoppedBecause: 'The window was closed while this ran, so it stopped. Run it again to finish.' })), 'Research stopped. The window was closed while this ran, so it stopped. Run it again to finish.');
  assert.equal(endedWords(snap({ status: 'failed' })), 'Research failed. Run it again or skip it.');
  assert.match(endedWords(snap({ status: 'budget-stopped', stoppedBecause: 'The model budget for today is spent.' }))!, /^Research stopped\. The model budget for today is spent\. Run it again or skip it\.$/);
});
