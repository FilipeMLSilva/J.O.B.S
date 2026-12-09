// The consent of outward writes, and the question dedup.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GateRegistry } from '../devagent/pipeline/gates.js';
import { LM_TOOLS, type LmToolDeps } from './core.js';
import { sameOpenQuestion } from './askDedup.js';
import { outwardConsent } from './outwardConsent.js';
import { prepareConfirmed } from './prepareConfirm.js';
import { PersonYes, bodyHash } from './personYes.js';

const tool = (n: string) => LM_TOOLS.find((t) => t.name === n)!;
const deps = (automatic = false): LmToolDeps => ({ postReviewAutomatic: () => automatic }) as unknown as LmToolDeps;
const TICKET = { title: 'Fix login', story: 'As a user I log in', criteria: ['it works'] };

test('B-02: a tool whose only consent is the chat card, called with no invocation token, asks on the cockpit card and runs only on a click; fail closed', async () => {
  for (const [name, input] of [['jobs_adhocCreateTicket', TICKET], ['jobs_writeAgent', { name: 'Tester', markdown: '---\nname: Tester\n---\nbody' }]] as const) {
    const asked: { title: string; detail: string; key?: string }[] = [];
    const no = await outwardConsent(tool(name), { ...input, ticketKey: 'ABC-1' }, deps(), { present: false, ask: async (title, detail, _yes, key) => (asked.push({ title, detail, ...(key ? { key } : {}) }), false) });
    assert.match(no ?? '', /^Not allowed: nobody has this chat open/, name);
    assert.equal(asked.length, 1, `${name} asked on the card`);
    assert.ok(asked[0]!.detail.length > 20, 'the card carries the exact payload');
    assert.equal(asked[0]!.key, 'ABC-1', 'bound to the item');
    assert.equal(await outwardConsent(tool(name), input, deps(), { present: false, ask: async () => true }), undefined, 'a click lets it run');
    assert.equal(await outwardConsent(tool(name), input, deps(), { present: false, ask: async () => { throw new Error('page gone'); } }), 'Not allowed: nobody has this chat open, so J.O.B.S asked on its card in the cockpit and the person did not allow it. Nothing was done. Do not try it another way.', 'a card that cannot be shown is a no');
    let calls = 0;
    assert.equal(await outwardConsent(tool(name), input, deps(), { present: true, ask: async () => (calls++, false) }), undefined, 'a chat the person has open: VS Code\'s card asks, not this');
    assert.equal(calls, 0);
  }
});

test('B-02: jobs_postReview from a background chat asks on its own PR approval (own-card), never assuming the chat card; the other outward writers are flagged', () => {
  assert.equal(tool('jobs_postReview').outward, 'own-card');
  assert.equal(tool('jobs_adhocCreateTicket').outward, 'ask');
  assert.equal(tool('jobs_writeAgent').outward, 'ask');
});

test('B-03: a personApproved the model wrote is no yes; only a yes the person gave on the cockpit card to a question showing THAT body and verdict is', () => {
  const post = tool('jobs_postReview');
  const input = { repo: 'acme/api', number: 7, verdict: 'approve', body: 'Approve. The fix is correct and covered.', personApproved: 'yes, post it' };
  assert.ok(prepareConfirmed(post, input, deps(), () => false).confirmationMessages, 'the model\'s own claim of a yes still asks');
  const registry = new GateRegistry();
  const spec = { context: 'Review text:\nApprove. The fix is correct and covered.\nVerdict: Approve', question: 'Post this review?', options: [{ id: 'post', label: 'Post it', does: 'posts' }, { id: 'no', label: 'Do not post it', does: 'no' }], select: 'one' as const, kind: 'decision' as const };
  const yes = new PersonYes();
  const g = registry.register({ runId: 'ask-1', step: 'ask', repos: [], key: 'ABC-1', title: 'Post this review?', message: 'c', ask: spec });
  const gate = g.gate;
  // a chat relay of the same answer is not the person's own
  yes.noteAnswer(gate, { action: 'choose', options: ['post'] }, 'the chat', 1000);
  assert.equal(yes.has(input.body, 'approve', 1001), false, 'via the chat: the model\'s relay');
  yes.noteAnswer(gate, { action: 'choose', options: ['no'] }, 'the cockpit', 1000);
  assert.equal(yes.has(input.body, 'approve', 1001), false, 'a no');
  yes.noteAnswer(gate, { action: 'choose', options: ['post'] }, 'the cockpit', 1000);
  assert.equal(yes.has(input.body, 'approve', 1001), true, 'the person\'s yes on the card, for this body and verdict');
  assert.equal(yes.has('A different review text, never shown.', 'approve', 1001), false, 'another body');
  assert.equal(yes.has(input.body, 'request-changes', 1001), false, 'another verdict');
  assert.equal(yes.has(input.body, 'approve', 1000 + 31 * 60_000), false, 'it lapses');
  assert.notEqual(bodyHash(input.body), bodyHash('other'));
  assert.equal(bodyHash(' Approve.  The fix\nis correct and covered. '), bodyHash('approve. the fix is correct and covered.'));
});

test('B-03: the registered post tool\'s confirmation lifts only for a recorded yes', async () => {
  const { resetPersonYes } = await import('./personYes.js');
  const yes = resetPersonYes();
  const post = tool('jobs_postReview');
  const input = { repo: 'acme/api', number: 7, verdict: 'approve', body: 'Looks right to me.', personApproved: 'yes' };
  assert.ok(prepareConfirmed(post, input, deps(), () => false).confirmationMessages);
  const registry = new GateRegistry();
  const g = registry.register({ runId: 'ask-2', step: 'ask', repos: [], key: 'ABC-1', title: 'q', message: 'c', ask: { context: 'Looks right to me. approve', question: 'Post?', options: [{ id: 'y', label: 'Yes, post it', does: 'd' }, { id: 'n', label: 'No', does: 'd' }], select: 'one', kind: 'decision' } });
  yes.noteAnswer(g.gate, { action: 'choose', options: ['y'] }, 'the cockpit', Date.now());
  assert.equal(prepareConfirmed(post, { ...input, personApproved: '' }, deps(), () => false).confirmationMessages, undefined);
  resetPersonYes();
});

test('B-06: the same question is the same only with the same options and the same chat', () => {
  const registry = new GateRegistry();
  const ask = { context: 'c', question: 'Proceed?', options: [{ id: 'yes', label: 'Yes', does: 'd' }, { id: 'no', label: 'No', does: 'd' }], select: 'one' as const, kind: 'decision' as const, chat: 'Dev - ABC-1' };
  const g = registry.register({ runId: 'ask-1', step: 'ask', repos: [], key: 'ABC-1', title: 'Proceed?', message: 'c', ask }).gate;
  const spec = { question: 'Proceed?', options: [{ id: 'yes' }, { id: 'no' }] };
  assert.equal(sameOpenQuestion(g, 'ABC-1', spec, 'Dev - ABC-1'), true);
  assert.equal(sameOpenQuestion(g, 'ABC-1', { question: 'Proceed?', options: [{ id: 'deploy' }, { id: 'skip' }] }, 'Dev - ABC-1'), false, 'other options');
  assert.equal(sameOpenQuestion(g, 'ABC-1', spec, 'PO - ABC-1'), false, 'other chat');
  assert.equal(sameOpenQuestion(g, 'ABC-2', spec, 'Dev - ABC-1'), false, 'other item');
});

test('B-05: waiting for the person\'s answer (followAsk) gives the ticket\'s lane back, so a write never queues behind a human', () => {
  const src = readFileSync(join(__dirname, 'register.ts'), 'utf8');
  const at = src.indexOf('const followAsk = async');
  assert.ok(at > 0);
  assert.match(src.slice(at, at + 700), /yieldLane\(\);/);
});
