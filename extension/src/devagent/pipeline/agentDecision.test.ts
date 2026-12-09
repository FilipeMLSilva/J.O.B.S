// the agent decides a choice (which repository; start with open questions) from the evidence, up to 3 tries; what it cannot
// decide is left to the person.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideChoice, parseDecision, type ChoiceQuestion } from './agentDecision.js';
import type { RoleAsk } from '../../models/ask.js';

const Q: ChoiceQuestion = {
  key: 'ABC-1',
  question: 'Which repository does ABC-1 change?',
  many: true,
  options: [
    { name: 'acme/api', evidence: ['the title names api'] },
    { name: 'acme/web', evidence: ['a past ticket was worked in web'] },
  ],
};

function model(answers: (string | null)[]) {
  const calls: Record<string, string>[] = [];
  const ask: RoleAsk = {
    async ask(prompt, vars) {
      assert.equal(prompt, 'decide-choice');
      calls.push(vars);
      const a = answers.shift();
      return a === null || a === undefined ? { ok: false, status: 'error', message: 'no model' } : { ok: true, text: a };
    },
  };
  return { ask, calls };
}

test('an answer is read only as option names; one only when the question allows one; "human" leaves it to the person', () => {
  assert.deepEqual(parseDecision('{"pick":["acme/api"],"human":false,"why":"the title names it"}', Q), { picks: ['acme/api'], why: 'the title names it' });
  assert.deepEqual(parseDecision('Sure: {"pick":["acme/api","acme/web"],"why":"both"}', Q), { picks: ['acme/api', 'acme/web'], why: 'both' });
  assert.deepEqual(parseDecision('{"pick":[],"human":true,"why":"a business call"}', Q), { human: 'a business call' });
  assert.match((parseDecision('{"pick":["acme/mobile"]}', Q) as { invalid: string }).invalid, /acme\/mobile is not one of the options/);
  assert.match((parseDecision('{"pick":["acme/api","acme/web"]}', { ...Q, many: false }) as { invalid: string }).invalid, /only one/);
  assert.match((parseDecision('no idea', Q) as { invalid: string }).invalid, /not one JSON object/);
});

test('the agent picks on its first try; the evidence and the options reach the model', async () => {
  const m = model(['{"pick":["acme/api"],"human":false,"why":"the title names api"}']);
  const d = await decideChoice(m.ask, { ...Q, ticket: { title: 'Add a field to the api', description: 'd' } });
  assert.deepEqual(d, { kind: 'pick', picks: ['acme/api'], why: 'the title names api', tries: 1 });
  assert.match(m.calls[0]!.OPTIONS_BLOCK!, /- acme\/api: the title names api\n- acme\/web: a past ticket was worked in web/);
  assert.match(m.calls[0]!.TICKET_BLOCK!, /^ABC-1: Add a field to the api/);
  assert.equal(m.calls[0]!.ATTEMPT_NOTE, '');
});

test('an unusable answer or "the person must decide" is retried with why, up to 3 tries; then it is the person\'s', async () => {
  const m = model(['{"pick":["acme/mobile"]}', '{"pick":[],"human":true,"why":"unclear"}', '{"pick":["acme/web"],"why":"the past ticket"}']);
  const d = await decideChoice(m.ask, Q);
  assert.deepEqual(d, { kind: 'pick', picks: ['acme/web'], why: 'the past ticket', tries: 3 });
  assert.match(m.calls[1]!.ATTEMPT_NOTE!, /^Try 2 of 3\. Your last answer could not be used: acme\/mobile is not one of the options/);
  assert.match(m.calls[2]!.ATTEMPT_NOTE!, /^Try 3 of 3\. Your last answer said the person must decide \(unclear\)/);
  const human = await decideChoice(model(['{"human":true,"why":"a business call"}', '{"human":true,"why":"a business call"}', '{"human":true,"why":"a business call"}']).ask, Q);
  assert.deepEqual(human, { kind: 'human', why: 'a business call', tries: 3 });
  const down = await decideChoice(model([null, null, null]).ask, Q);
  assert.equal(down.kind, 'human');
  assert.equal(down.tries, 3);
});
