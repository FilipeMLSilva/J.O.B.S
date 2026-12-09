// Item 8: topic-shift detection. Deterministic signals first (a ticket key change, a mode switch, a repo or file-territory
// change, phrases such as "new topic", "now let's", "next"); the light model (Haiku) only as a tie-breaker, and only when the
// signals are weak. Pure functions, and the tie-breaker over a fake ask.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { NO_REPORTS, setResilienceSink, type ResilienceEvent } from '../resilience/report.js';
import { setTunableSource } from '../resilience/tunables.js';
import { detectTopic, territoryOf, tieBreak } from './topic.js';
import { FakeAsk } from './testRig.js';

afterEach(() => {
  setResilienceSink(NO_REPORTS);
  setTunableSource(undefined);
});

test('a ticket key that differs from the last one is a strong signal, and the new key is remembered', () => {
  const v = detectTopic({ prompt: 'What about ABC-202 now?', lastTicket: 'ABC-101' });
  assert.equal(v.shift, 'yes');
  assert.deepEqual(v.reasons, ['ticket key changed from ABC-101 to ABC-202']);
  assert.equal(v.ticket, 'ABC-202');
});

test('the same ticket, no earlier ticket, or no ticket at all is no shift', () => {
  assert.equal(detectTopic({ prompt: 'Status of ABC-101?', lastTicket: 'ABC-101' }).shift, 'no');
  assert.equal(detectTopic({ prompt: 'Status of ABC-101?' }).shift, 'no');
  const none = detectTopic({ prompt: 'how are the plans doing', lastTicket: 'ABC-101' });
  assert.equal(none.shift, 'no');
  assert.equal(none.ticket, undefined);
});

test('the first ticket key of a prompt is the one compared', () => {
  const v = detectTopic({ prompt: 'compare ABC-101 with ABC-202', lastTicket: 'ABC-101' });
  assert.equal(v.shift, 'no');
  assert.equal(v.ticket, 'ABC-101');
});

test('a mode switch is a strong signal, in both directions; an unknown mode is none', () => {
  assert.equal(detectTopic({ prompt: 'carry on please', modeBefore: 'dev', mode: 'po' }).shift, 'yes');
  assert.deepEqual(detectTopic({ prompt: 'carry on please', modeBefore: 'po', mode: 'dev' }).reasons, ['mode switched from PO to Dev']);
  assert.equal(detectTopic({ prompt: 'carry on please', modeBefore: 'dev', mode: 'dev' }).shift, 'no');
  assert.equal(detectTopic({ prompt: 'carry on please', modeBefore: 'dev', mode: 'banana' }).shift, 'no');
  assert.equal(detectTopic({ prompt: 'carry on please', mode: 'po' }).shift, 'no');
});

// CHANGED 2026-10-16 (D3): this test used to pin "a different repo is a strong signal". A topic shift is a change of WORK, so a repo
// change is weak: it only makes the verdict `unsure` and the light model breaks the tie.
test('a different repo or folder is only a weak signal (unsure, never yes); the same area again is none', () => {
  const repo = detectTopic({ prompt: 'look at acme/billing-api for me', territory: 'acme/widget-api' });
  assert.equal(repo.shift, 'unsure');
  assert.match(repo.reasons[0]!, /work moved from acme\/widget-api to acme\/billing-api/);
  assert.equal(repo.territory, 'acme/billing-api');
  assert.equal(detectTopic({ prompt: 'open src/api/routes.ts please', territory: 'src/ui' }).shift, 'unsure');
  assert.equal(detectTopic({ prompt: 'open src/ui/button.ts please', territory: 'src/ui' }).shift, 'no');
  assert.equal(detectTopic({ prompt: 'open src/ui/button.ts please' }).territory, 'src/ui');
});

test('a repo change on the SAME ticket stays unsure; with a new ticket key it is yes (the key is what makes it strong)', () => {
  assert.equal(detectTopic({ prompt: 'on ABC-1 look at acme/billing-api', lastTicket: 'ABC-1', territory: 'acme/widget-api' }).shift, 'unsure');
  const v = detectTopic({ prompt: 'on ABC-2 look at acme/billing-api', lastTicket: 'ABC-1', territory: 'acme/widget-api' });
  assert.equal(v.shift, 'yes');
  assert.match(v.reasons[0]!, /ticket key changed/);
  assert.match(v.reasons[1]!, /work moved/);
});

test('a role change is a strong signal: Dev, Review and PO, in any direction; the same or an unknown role is none', () => {
  assert.equal(detectTopic({ prompt: 'carry on please', roleBefore: 'dev', role: 'review' }).shift, 'yes');
  assert.deepEqual(detectTopic({ prompt: 'carry on please', roleBefore: 'review', role: 'po' }).reasons, ['role switched from Review to PO']);
  assert.deepEqual(detectTopic({ prompt: 'carry on please', roleBefore: 'po', role: 'dev' }).reasons, ['role switched from PO to Dev']);
  assert.equal(detectTopic({ prompt: 'carry on please', roleBefore: 'review', role: 'review' }).shift, 'no');
  assert.equal(detectTopic({ prompt: 'carry on please', roleBefore: 'dev', role: 'banana' }).shift, 'no');
  assert.equal(detectTopic({ prompt: 'carry on please', role: 'po' }).shift, 'no');
});

test('ad-hoc work linked with a ticket is a strong signal, whatever the prompt says', () => {
  const v = detectTopic({ prompt: 'carry on please', adhocLinked: 'TESTING-123' });
  assert.equal(v.shift, 'yes');
  assert.deepEqual(v.reasons, ['ad-hoc work was linked with TESTING-123']);
  assert.equal(detectTopic({ prompt: 'carry on please' }).shift, 'no');
});

test('any Jira key counts as a ticket (ABC-1234, TESTING-123, AB2-7), not only the TASK placeholder', () => {
  for (const [a, b] of [['ABC-1234', 'ABC-1235'], ['TESTING-123', 'TESTING-124'], ['AB2-7', 'XY9-70'], ['TASK-0000', 'ABC-1']] as const) {
    const v = detectTopic({ prompt: `what about ${b}?`, lastTicket: a });
    assert.equal(v.shift, 'yes', `${a} -> ${b}`);
    assert.equal(v.ticket, b);
  }
});

test('territoryOf: a file gives its first two folders, a repo gives owner/name, a URL or a bare word gives nothing', () => {
  assert.equal(territoryOf('see src/ui/forms/field.ts'), 'src/ui');
  assert.equal(territoryOf('see `lib/a.ts`'), 'lib');
  assert.equal(territoryOf('review acme/widget-api#12'), 'acme/widget-api');
  assert.equal(territoryOf('go to https://example.test/path'), undefined);
  assert.equal(territoryOf('nothing to see'), undefined);
});

test('a phrase that says so is strong', () => {
  for (const p of ['new topic: how do releases work?', "now let's look at the docs", "let's move on to something else", 'switching to the billing questions', 'an unrelated question about licences']) {
    const v = detectTopic({ prompt: p });
    assert.equal(v.shift, 'yes', p);
    assert.match(v.reasons[0]!, /^you said so \("/);
  }
});

test('"next", "by the way" and "also" are weak: unsure, not yes', () => {
  for (const p of ['next, what about the docs?', 'by the way, who owns this?', 'Also please check the lockfile', 'separate question: why is CI slow']) {
    const v = detectTopic({ prompt: p });
    assert.equal(v.shift, 'unsure', p);
    assert.match(v.reasons[0]!, /^the message opens with "/);
  }
  assert.equal(detectTopic({ prompt: 'what is next in the plan for the sprint?' }).shift, 'no', 'only at the start');
});

test('a phrase in a very short prompt does not count; the length is a tunable', () => {
  assert.equal(detectTopic({ prompt: 'next' }).shift, 'no');
  assert.equal(detectTopic({ prompt: 'new topic' }).shift, 'no', 'under 12 characters');
  setTunableSource((k) => (k === 'context.topic.minPromptChars' ? 3 : undefined));
  assert.equal(detectTopic({ prompt: 'new topic' }).shift, 'yes');
});

test('a strong signal outweighs a weak one in the same prompt, and all reasons are kept', () => {
  const v = detectTopic({ prompt: 'next, look at ABC-9', lastTicket: 'ABC-1' });
  assert.equal(v.shift, 'yes');
  assert.equal(v.reasons.length, 2);
  assert.match(v.reasons[0]!, /ticket key changed/);
});

test('a plain follow-up has no signal at all', () => {
  const v = detectTopic({ prompt: 'and what does the second step do?', lastTicket: 'ABC-1', territory: 'acme/widget-api', modeBefore: 'dev', mode: 'dev' });
  assert.deepEqual(v, { shift: 'no', reasons: [] });
});

// ---- the light model, only as a tie-breaker -------------------------------------------------------------------------

const recent = [{ at: 1, role: 'user' as const, text: 'about ABC-1' }, { at: 2, role: 'assistant' as const, text: 'it is planned' }];

test('the tie-breaker asks the light role prompt with the recent turns and the new prompt, and reads its yes or no', async () => {
  const ask = new FakeAsk();
  ask.script['topic-tiebreak'] = () => ({ ok: true, text: 'Sure: {"shift": true}' });
  assert.equal(await tieBreak(ask, recent, 'next, what about docs?'), true);
  assert.equal(ask.calls.length, 1);
  assert.equal(ask.calls[0]!.prompt, 'topic-tiebreak');
  assert.match(ask.calls[0]!.vars.RECENT_BLOCK!, /user: about ABC-1\nassistant: it is planned/);
  assert.equal(ask.calls[0]!.vars.NEW_BLOCK, 'next, what about docs?');
  ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift": false}' });
  assert.equal(await tieBreak(ask, recent, 'also, one more thing'), false);
});

test('only the last four turns and bounded text go to the model', async () => {
  const ask = new FakeAsk();
  ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift":false}' });
  const many = Array.from({ length: 10 }, (_, i) => ({ at: i, role: 'user' as const, text: `turn ${i} ${'x'.repeat(1000)}` }));
  await tieBreak(ask, many, 'y'.repeat(2000));
  const v = ask.calls[0]!.vars;
  assert.equal(v.RECENT_BLOCK!.split('\n').length, 4);
  assert.ok(v.RECENT_BLOCK!.includes('turn 9') && !v.RECENT_BLOCK!.includes('turn 5'));
  assert.ok(v.RECENT_BLOCK!.split('\n').every((l) => l.length <= 'user: '.length + 300));
  assert.equal(v.NEW_BLOCK!.length, 600);
});

test('when the model cannot answer, the answer is undefined (no shift stands) and a report says why', async () => {
  const out: ResilienceEvent[] = [];
  setResilienceSink({ report: (e) => void out.push(e) });
  const ask = new FakeAsk(); // no script: not ok
  assert.equal(await tieBreak(ask, recent, 'next one'), undefined);
  ask.script['topic-tiebreak'] = () => ({ ok: true, text: 'I think maybe' });
  assert.equal(await tieBreak(ask, recent, 'next one'), undefined);
  ask.script['topic-tiebreak'] = () => ({ ok: true, text: '{"shift":"yes"}' });
  assert.equal(await tieBreak(ask, recent, 'next one'), undefined, 'a string is not the boolean the prompt asks for');
  ask.script['topic-tiebreak'] = () => { throw new Error('model exploded'); };
  assert.equal(await tieBreak(ask, recent, 'next one'), undefined);
  assert.equal(out.length, 4);
  assert.ok(out.every((e) => e.kind === 'prescreen_skipped' && e.outcome === 'fell-back' && e.stage === 'topic-tiebreak' && e.via === 'skip'));
  assert.match(out[0]!.sample!, /unavailable: no model/);
  assert.match(out[1]!.sample!, /not the JSON/);
  assert.match(out[3]!.sample!, /model exploded/);
});
