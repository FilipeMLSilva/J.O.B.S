// .2 (Opus ruling B5a #4): the credit cap is recognised by its TYPE (`instanceof CreditCapError`, carried on as the error code 'credit-cap'), never by the words of
// its message. Scripted ports only.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CreditCapError } from '../../budget/credits.js';
import { DeepReviews, type DeepReviewPorts } from '../../review/deepReview.js';
import { runCall } from '../../runner/call.js';
import { SELF_REVIEW_CONTRACT, createSelfModeReviewer } from './selfMode.js';
import { createSelfReviewer } from './selfReview.js';
import { isCreditStop } from './selfLoop.js';

const T = { timeout: 30_000 };
const breach = { scope: 'run' as const, used: 41, limit: 40 };
const cap = (): CreditCapError => new CreditCapError(breach as never);
const input = { key: 'ABC-1', title: 't', plan: 'p', diff: 'd', criteria: [], files: [] } as Record<string, unknown> as never;

test('isCreditStop reads the error code, not the words', T, () => {
  assert.ok(isCreditStop({ code: 'credit-cap' }));
  assert.ok(!isCreditStop({}));
  assert.ok(!isCreditStop({ code: undefined }));
});

test('runCall: a CreditCapError from the model is the failure with code credit-cap; a plain error that SAYS "credit cap" is not', T, async () => {
  const run = (err: Error) => runCall(SELF_REVIEW_CONTRACT, { built: { key: 'k', diff: '', files: [], criteria: [], sources: [], notShown: [], graph: [], given: [], depth: 2, widened: false } } as never, { ask: async () => { throw err; }, scan: async () => false }, { runId: 'r' });
  const typed = await run(cap());
  assert.ok(!typed.ok && typed.kind === 'ask-failed' && typed.code === 'credit-cap');
  const worded = await run(new Error('Run credit cap reached. Nothing was sent. Raise jobs.budget.creditsPerRun'));
  assert.ok(!worded.ok && worded.code === undefined, 'only the type counts');
});

test('both self-reviewers carry the code on their failure', T, async () => {
  const ask = { ask: async () => { throw cap(); }, scan: async () => false } as never;
  const legacy = await createSelfReviewer(ask).review(input);
  assert.ok(!legacy.ok && legacy.code === 'credit-cap');
  const mode = await createSelfModeReviewer(ask, { instructions: 'I' }).review({ ...(input as never as Record<string, unknown>), built: { key: 'k', diff: '', files: [], criteria: [], sources: [], notShown: [], graph: [], given: [], depth: 2, widened: false } } as never);
  assert.ok(!mode.ok && mode.code === 'credit-cap');
  const worded = await createSelfReviewer({ ask: async () => { throw new Error('credit cap reached'); }, scan: async () => false } as never).review(input);
  assert.ok(!worded.ok && worded.code === undefined);
});

test('the in-depth review does not retry a CreditCapError, and does retry a plain error that only mentions a credit cap', T, async () => {
  const run = async (err: Error): Promise<{ calls: number; reason?: string }> => {
    let calls = 0;
    const ports: DeepReviewPorts = {
      ticket: async () => {
        calls++;
        throw err;
      },
      criteria: async () => [],
      diff: async () => '',
      ask: async () => '',
      hold: async () => undefined,
      trace: () => undefined,
    };
    const deep = new DeepReviews(ports);
    deep.start('ABC-1', [{ repo: 'a/b', number: 1 }]);
    const s = await deep.wait('ABC-1');
    return { calls, reason: s?.reason };
  };
  assert.equal((await run(cap())).calls, 1, 'the cap is final');
  assert.equal((await run(new Error('credit cap reached'))).calls, 2, 'a message is not the type: tried once more');
});
