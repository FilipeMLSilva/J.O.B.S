// Finish (B1): the Definition of Ready and the "PO Research" section, each tested both ways: what refuses, what lets through; what is dropped, what is kept.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRefusal, definitionOfReady, markReadyRefusal, type Overrule } from './readiness.js';
import { factOf, readsLikeInstruction, researchSection, withResearchSection } from './researchSection.js';
import { PLACES, type Finding, type PoTicketText, type RunSnapshot } from './types.js';

const TEXT: PoTicketText = { key: 'SHOP-47', project: 'SHOP', title: 'Refund', what: 'Refund to the gift card.', why: 'Customers ask.', accs: ['A refund shows in the order.'], edgeCases: ['Guest buyer'], intentConfirmed: true, classificationSet: true, edgeStates: ['settled'] };

const finding = (over: Partial<Finding> = {}): Finding => ({ id: 'contradiction:aa', kind: 'contradiction', severity: 'blocker', title: 'Returns window differs', meaning: 'The ticket says 30 days, the product allows 14.', evidence: [{ kind: 'code', path: 'src/returns.ts', line: 12, quote: 'DAYS = 14' }], confidence: 'settled', by: 'model', ...over });

const snap = (findings: Finding[], over: Partial<RunSnapshot> = {}): RunSnapshot => ({ ticket: 'SHOP-47', status: 'done', partial: false, looking: [], rows: PLACES.map((place) => ({ place, state: 'done', result: 'ok', blocks: 1 })), evidence: [], evidenceCount: 0, findings, dropped: { unsupported: 0, stale: 0, reasons: [] }, sourcesRead: [], sourcesLine: '', notes: [], modelCalls: { planned: 1, used: 1 }, startedAt: 1, ...over });

const over = (id: string, reason = 'Agreed with legal.', severity: Finding['severity'] = 'blocker'): Overrule => ({ findingId: id, reason, by: 'Pat', at: Date.UTC(2026, 10, 6), severity, title: 'x' });

describe('Definition of Ready: a list of what is open, no score', () => {
  it('everything green is ready, and every line says why in words', () => {
    const r = definitionOfReady({ text: TEXT, run: { snapshot: snap([]), current: true }, overrules: [] });
    assert.equal(r.ready, true);
    assert.deepEqual(r.lines.map((l) => l.id), ['intent', 'research', 'blockers', 'testable', 'edge-cases', 'classification', 'duplicates']);
    assert.ok(r.lines.every((l) => l.state === 'ok' && l.detail.length > 5));
    assert.equal(markReadyRefusal(r), undefined);
    assert.equal(createRefusal(r), undefined);
  });

  it('an open blocker: Create AND Mark backlog ready refuse and name it; the other way: an overrule WITH a reason opens the door', () => {
    const f = finding();
    const open = definitionOfReady({ text: TEXT, run: { snapshot: snap([f]), current: true }, overrules: [] });
    assert.equal(open.ready, false);
    assert.match(createRefusal(open)!, /Not created: 1 blocker .*Returns window differs/);
    assert.match(markReadyRefusal(open)!, /No open blocker/);
    const waved = definitionOfReady({ text: TEXT, run: { snapshot: snap([f]), current: true }, overrules: [over(f.id, '   ')] });
    assert.equal(waved.openBlockers.length, 1, 'an empty reason overrules nothing');
    const decided = definitionOfReady({ text: TEXT, run: { snapshot: snap([f]), current: true }, overrules: [over(f.id)] });
    assert.equal(decided.openBlockers.length, 0);
    assert.equal(createRefusal(decided), undefined);
    assert.equal(decided.ready, true);
  });

  it('should-fix and notes never stop Create or Mark ready by themselves', () => {
    const r = definitionOfReady({ text: TEXT, run: { snapshot: snap([finding({ id: 'a', severity: 'should-fix', kind: 'missing-edge-case' }), finding({ id: 'b', severity: 'note', kind: 'scope' })]), current: true }, overrules: [] });
    assert.equal(createRefusal(r), undefined);
    assert.equal(r.ready, true);
  });

  it('research: not run, stale after any edit, partial, skipped (2.5.5: a reason optional); each says how to close it', () => {
    const line = (i: Parameters<typeof definitionOfReady>[0]) => definitionOfReady(i).lines.find((l) => l.id === 'research')!;
    assert.match(line({ text: TEXT, overrules: [] }).detail, /has not run/);
    assert.match(line({ text: TEXT, run: { snapshot: snap([]), current: false }, overrules: [] }).detail, /text changed since research ran/);
    assert.match(line({ text: TEXT, run: { snapshot: snap([], { partial: true, status: 'stopped' }), current: true }, overrules: [] }).detail, /partial/);
    assert.equal(line({ text: TEXT, overrules: [], skipped: { reason: 'Copy change.', by: 'Pat', at: 1 } }).state, 'ok');
    const bare = line({ text: TEXT, overrules: [], skipped: { reason: '  ', by: 'Pat', at: 1 } });
    assert.equal(bare.state, 'ok', 'a skip with no reason is a skip');
    assert.equal(bare.detail, 'Skipped. The developers see that it was.');
  });

  it('vague criteria, unsettled edge cases, no classification, a duplicate: each is its own open line, closed by its own way', () => {
    const vague = finding({ id: 'v', kind: 'untestable-ac', severity: 'should-fix', title: 'Criterion 1 is vague' });
    const dup = finding({ id: 'd', kind: 'duplicate', severity: 'should-fix', title: 'SHOP-30 looks the same' });
    const r = definitionOfReady({ text: { ...TEXT, edgeStates: ['open', 'inconclusive'], classificationSet: false, intentConfirmed: false }, run: { snapshot: snap([vague, dup]), current: true }, overrules: [] });
    assert.deepEqual(r.lines.filter((l) => l.state === 'open').map((l) => l.id), ['intent', 'testable', 'edge-cases', 'classification', 'duplicates']);
    const refusal = markReadyRefusal(r)!;
    for (const w of ['What and Why confirmed', 'Every criterion can be tested', 'edge case', 'Classification set', 'duplicate']) assert.match(refusal, new RegExp(w));
    const devs = definitionOfReady({ text: { ...TEXT, edgeStates: ['inconclusive'], refineByDevs: true }, run: { snapshot: snap([]), current: true }, overrules: [] });
    assert.equal(devs.lines.find((l) => l.id === 'edge-cases')!.state, 'ok', 'tagged Refine by Devs counts');
  });
});

describe('the PO Research section: direction, not how-tos', () => {
  it('reads like an instruction -> never written as it is; a fact stays', () => {
    for (const bad of ['Add a check in the basket function', 'Refactor the returns handler', 'Use a cache for the postcode lookup', 'The code should be changed to validate earlier', 'The `returns()` function needs a guard', 'Fix validateAddress in the checkout service']) {
      assert.equal(readsLikeInstruction(bad), true, bad);
    }
    for (const fine of ['Returns are 14 days in the product and the policy page says 30', 'A very similar ticket, SHOP-30, was closed last month', 'The postcode is checked on submit, the docs say before payment']) {
      assert.equal(readsLikeInstruction(fine), false, fine);
    }
    assert.equal(factOf({ kind: 'contradiction', title: 'Add a check in the basket function' }), 'What the ticket says differs from what the product does or what was decided');
    assert.equal(factOf({ kind: 'contradiction', title: 'Returns are 14 days, not 30.' }), 'Returns are 14 days, not 30');
  });

  it('an instruction-like finding is written as a fact; the section holds no code and no how-to', () => {
    const sec = researchSection({ findings: [finding({ title: 'Add a guard in `checkout()` so returns are 14 days' }), finding({ id: 'b', kind: 'scope', severity: 'note', title: 'The payments team owns the refund contract', evidence: [{ kind: 'code', path: 'CODEOWNERS', line: 3, quote: '/payments @pay' }] })], overrules: [] })!;
    assert.match(sec, /^## PO Research\n/);
    assert.doesNotMatch(sec, /guard|checkout\(\)|`/);
    assert.match(sec, /Blocking: What the ticket says differs/);
    assert.match(sec, /Note: The payments team owns the refund contract\. See CODEOWNERS:3/);
    assert.doesNotMatch(sec, /DAYS = 14/, 'a place to look, never an excerpt');
  });

  it('the cap holds: about twelve lines, the most severe first, and "N more findings in J.O.B.S"', () => {
    const many = Array.from({ length: 20 }, (_, i) => finding({ id: `f${i}`, severity: i === 19 ? 'blocker' : 'note', kind: 'scope', title: `Fact number ${i}` }));
    const sec = researchSection({ findings: many, overrules: [] })!;
    const lines = sec.split('\n');
    assert.equal(lines.length - 1, 12, 'twelve lines under the heading, the last one says what was cut');
    assert.match(lines[1]!, /Blocking: Fact number 19/, 'the most severe first');
    assert.match(lines.at(-1)!, /^- 9 more findings in J\.O\.B\.S\.$/);
    assert.equal(researchSection({ findings: many.slice(0, 3), overrules: [] })!.split('\n').length, 4, 'under the cap nothing is cut');
  });

  it('an overrule carries who, when and the reason, and the overruled finding is not also written as standing; skipped research carries its reason', () => {
    const f = finding();
    const sec = researchSection({ findings: [f], overrules: [over(f.id, 'Legal confirmed 30 days.')] })!;
    assert.match(sec, /Overruled by Pat on 2026-11-06: Returns window differs\. Reason: Legal confirmed 30 days\./);
    assert.doesNotMatch(sec, /Blocking/);
    assert.match(researchSection({ findings: [], overrules: [], skipped: { reason: 'Copy change only.', by: 'Pat', at: 1 } })!, /Research was skipped by the product owner: Copy change only\./);
    assert.match(researchSection({ findings: [], overrules: [] })!, /found nothing that needs the developers/);
  });

  it('writing it into a description: replaced, never doubled, everything else kept; a wiki heading is ours too', () => {
    const sec = '## PO Research\n- Note: One.';
    const first = withResearchSection('## What\nA\n\n## Why\nB', sec);
    assert.equal(first, '## What\nA\n\n## Why\nB\n\n## PO Research\n- Note: One.\n');
    const second = withResearchSection(first, '## PO Research\n- Note: Two.');
    assert.equal((second.match(/PO Research/g) ?? []).length, 1);
    assert.match(second, /Note: Two\./);
    assert.doesNotMatch(second, /Note: One\./);
    const mid = withResearchSection('## What\nA\n\n## PO Research\n- old\n\n## Acceptance Criteria\n- keep me', sec);
    assert.match(mid, /## Acceptance Criteria\n- keep me/);
    assert.doesNotMatch(mid, /- old/);
    assert.equal((withResearchSection('h2. What\nA\n\nh2. PO Research\n- old', sec).match(/PO Research/g) ?? []).length, 1);
    assert.equal(withResearchSection('', sec), `${sec}\n`);
  });
});
