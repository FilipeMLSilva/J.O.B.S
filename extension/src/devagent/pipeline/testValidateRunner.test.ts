// The Tests step's validation now runs through `runner.call` (the first existing pipeline call routed through it). Behaviour is unchanged: the same
// reasons in the same words, the same result shape, and now one action-record line per call. Scripted model; no real model.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActionRecorder, MemoryRecordFile, type ActionLine } from '../../runner/record.js';
import type { SelfReviewAsk } from './selfReview.js';
import { createTestValidator, testValidatePrompt, type TestValidateInput } from './testValidate.js';

const T = { timeout: 30_000 };
const input: TestValidateInput = { key: 'SHOP-1', criteria: ['a'], suites: [], tests: [], map: [] };
const GOOD = JSON.stringify({ verdict: 'pass', summary: 'fine', criteria: [{ n: 1, met: true, note: 'proven' }], findings: [] });

function ports(answer: string | Error, over: Partial<SelfReviewAsk> = {}): { deps: SelfReviewAsk; prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    deps: {
      ask: async (p) => {
        prompts.push(p);
        if (answer instanceof Error) throw answer;
        return { text: answer, model: 'opus-x', note: 'fell back' };
      },
      scan: async () => false,
      ...over,
    },
  };
}

test('testValidate through the runner: the same prompt is sent and the same result comes back', T, async () => {
  const { deps, prompts } = ports(GOOD);
  const r = await createTestValidator(deps).validate(input);
  assert.deepEqual(prompts, [testValidatePrompt(input)], 'no instructions are added: the prompt is the one input builder text');
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && [r.verdict, r.summary, r.model, r.note], ['pass', 'fine', 'opus-x', 'fell back']);
});

test('testValidate through the runner: the failure reasons are the old words', T, async () => {
  assert.deepEqual(await createTestValidator(ports(GOOD, { scan: async () => true }).deps).validate(input), { ok: false, reason: 'a probable secret is in the tests or their output, so nothing was sent to the model' });
  assert.deepEqual(await createTestValidator(ports('nope').deps).validate(input), { ok: false, reason: "the model (opus-x) answered, but not with the validation's JSON" });
  assert.deepEqual(await createTestValidator(ports(new Error('no model')).deps).validate(input), { ok: false, reason: 'no model' });
  assert.deepEqual(await createTestValidator(ports(GOOD, { scan: async () => { throw new Error('scan down'); } }).deps).validate(input), { ok: false, reason: 'scan down' });
});

test('testValidate through the runner: the call is on the action record', T, async () => {
  const file = new MemoryRecordFile();
  const rec = new ActionRecorder(file, 'store/SHOP-1', 'SHOP-1', 'tests');
  await createTestValidator(ports(GOOD).deps, () => rec).validate(input);
  const lines = (file.files.get(rec.path) ?? []).map((l) => JSON.parse(l) as ActionLine);
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0]!.action, lines[0]!.model, lines[0]!.outcome, lines[0]!.runId], ['test-validation', 'opus-x', 'ok', 'SHOP-1']);
});
