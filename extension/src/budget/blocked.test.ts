// budget, open points (a) and (b): an administrator's or organisation's Copilot budget can refuse a call that J.O.B.S's own
// caps would have allowed (`LanguageModelError` code `Blocked`, or a message that says the credits are out). That is a budget event:
// a plain-language error, a breakage report, no retry on another model. And `countTokens` is optional (engines ^1.90): the fallback
// is chars/4, marked estimated. The routing and the cap/measure rules are tested through their real modules over fakes.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { countOrEstimate, resolveCapTokens } from '../context/cap.js';
import { ProbeBook } from '../models/roles.js';
import { countCall, lmErrorText, RoutedLmProvider } from '../models/routing.js';
import { NO_REPORTS, setResilienceSink, type ResilienceEvent } from '../resilience/report.js';
import { AdminBudgetBlockedError, adminBudgetBlock, isAdminBudgetBlock } from './blocked.js';

afterEach(() => setResilienceSink(NO_REPORTS));

/** What `vscode.LanguageModelError` looks like to us: an Error with a string `code`. */
const lmError = (code: string, message: string): Error => Object.assign(new Error(message), { code, name: 'NoPermissions' });

test('a LanguageModelError with code Blocked is an admin budget block, whatever its message says', () => {
  assert.ok(isAdminBudgetBlock(lmError('Blocked', 'something unrelated')));
  assert.ok(isAdminBudgetBlock(lmError('blocked', 'x')));
  assert.ok(isAdminBudgetBlock(lmError('BLOCKED', 'x')));
});

test('the budget words in a message are told from other failures', () => {
  for (const m of [
    'You are out of credits',
    'out of AI credits for this billing period',
    'No AI credits remaining',
    'Your credits are exhausted',
    'All credits used',
    'The budget has been exceeded',
    'budget reached',
    'organization spending limit hit',
    'Quota exceeded for this user',
    'quota limit',
    // D4(b): "blocked" is fine when the same message gives an explicit budget, credit, quota or spending-limit reason.
    'Request was blocked: your organization spending limit was reached',
    'Blocked: your monthly premium request quota is exhausted',
    'You have reached your credit limit',
    'Insufficient AI credits',
    'Your user-level budget of 0 blocks this model',
  ]) {
    assert.ok(isAdminBudgetBlock(new Error(m)), m);
  }
  for (const m of ['socket hang up', 'The model returned no answer', 'Model not found', 'rate limited, retry in 3 s', 'budget', 'credits', 'a blocker was found', 'blockchain',
    // D4(b), 2026-10-16: a bare "blocked" is not a budget block. These were all read as one by the old rule.
    'blocked by content filter', 'The response was blocked by the content filter', 'Request blocked by policy', 'blocked: invalid request',
    // CHANGED 2026-10-16 (D4b): this message used to be a positive case, on the strength of "blocked" alone. With no budget, credit,
    // quota or spending-limit phrase it is not one (with the `Blocked` code it still is, below).
    'Request was blocked: your plan has no premium access']) {
    assert.ok(!isAdminBudgetBlock(new Error(m)), m);
  }
  assert.ok(isAdminBudgetBlock(lmError('Blocked', 'Request was blocked: your plan has no premium access')), 'the documented Blocked code still counts, whatever the wording');
  assert.ok(!isAdminBudgetBlock(lmError('NotFound', 'no such model')));
  assert.ok(!isAdminBudgetBlock(lmError('NotFound', 'blocked by content filter')));
  assert.ok(!isAdminBudgetBlock('Blocked'), 'a string is not an error');
  assert.ok(!isAdminBudgetBlock(undefined));
  assert.ok(!isAdminBudgetBlock({ code: 'Blocked' }), 'only Error instances');
});

test('adminBudgetBlock writes ONE breakage report and returns a plain error that says it is not a J.O.B.S cap', () => {
  const events: ResilienceEvent[] = [];
  const err = adminBudgetBlock(lmError('Blocked', 'Your organization budget is exhausted.'), 'light', { report: (e) => void events.push(e) });
  assert.ok(err instanceof AdminBudgetBlockedError);
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0], sample: undefined }, { kind: 'model_fallback', outcome: 'gave-up', attempts: 1, via: 'none', subject: 'admin-budget-blocked', stage: 'light', sample: undefined });
  assert.match(events[0]!.sample!, /^Blocked: Your organization budget is exhausted\./, 'the code and the exact wording come back for the maintainers');
  assert.match(err.message, /administrator or organisation budget/);
  assert.match(err.message, /not a J\.O\.B\.S cap/);
  assert.match(err.message, /Nothing was retried/);
  assert.match(err.message, /Ask your Copilot administrator/);
  assert.match(err.message, /Copilot said: Blocked: Your organization budget is exhausted\./);
  assert.equal(err.name, 'AdminBudgetBlockedError');
});

test('a sink that throws, or a non-Error, never breaks the mapping', () => {
  const err = adminBudgetBlock('credits exhausted', 'chat', { report: () => { throw new Error('disk'); } });
  assert.ok(err instanceof AdminBudgetBlockedError);
  assert.match(err.message, /Copilot said: credits exhausted/);
  const noCode = adminBudgetBlock(new Error('quota exceeded'), 'chat', { report: () => undefined });
  assert.match(noCode.message, /Copilot said: quota exceeded/);
});

// ---- through the routing: the real provider over a fake vscode.lm ----------------------------------------------------

function provider(send: (p: string) => Promise<string>, reports: ResilienceEvent[]): RoutedLmProvider {
  return new RoutedLmProvider({
    lm: { list: async () => [{ id: 'sonnet-id', family: 'claude-sonnet-5.5', name: 'Sonnet', send }, { id: 'haiku-id', family: 'claude-haiku-4.5', name: 'Haiku', send: async () => 'from haiku' }], pick: async () => undefined },
    settings: { wanted: () => undefined },
    decide: { askMissing: async () => 'stop' },
    book: new ProbeBook(() => 1_000),
    report: { report: (e) => void reports.push(e) },
    log: () => undefined,
  });
}

test('a Blocked answer from Copilot becomes the admin-budget error plus a report, and is NOT retried on another model', async () => {
  const reports: ResilienceEvent[] = [];
  let calls = 0;
  const p = provider(async () => {
    calls++;
    throw lmError('Blocked', 'quota exceeded');
  }, reports);
  await assert.rejects(p.requestCompletion({ prompt: 'p', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'role' }), AdminBudgetBlockedError);
  assert.equal(calls, 1, 'no second try, no other model');
  // The existing model_transient report is kept, and the admin block adds its own.
  assert.deepEqual(reports.map((r) => [r.kind, r.subject]), [['model_transient', 'sonnet-id'], ['model_fallback', 'admin-budget-blocked']]);
  assert.equal(reports[0]!.sample, 'Blocked: quota exceeded');
});

test('any other failure is raised as itself, with no admin-budget report', async () => {
  const reports: ResilienceEvent[] = [];
  const boom = new Error('socket hang up');
  const p = provider(async () => { throw boom; }, reports);
  await assert.rejects(p.requestCompletion({ prompt: 'p', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'role' }), (e) => e === boom);
  assert.deepEqual(reports.map((r) => r.kind), ['model_transient']);
});

test('lmErrorText keeps the code in front of the message', () => {
  assert.equal(lmErrorText(lmError('Blocked', 'nope')), 'Blocked: nope');
  assert.equal(lmErrorText(new Error('plain')), 'plain');
  assert.equal(lmErrorText('text'), 'text');
});

// ---- (b) countTokens is optional --------------------------------------------------------------------------------------

test('countCall uses the model\'s own countTokens and is not estimated', async () => {
  const seen: string[] = [];
  const t = await countCall({ countTokens: async (x) => (seen.push(x), x.length * 10) }, 'abc', 'de');
  assert.deepEqual(t, { inputTokens: 30, outputTokens: 20 });
  assert.deepEqual(seen, ['abc', 'de']);
});

test('without countTokens (a VS Code before it existed) the figures are chars / 4 and marked estimated', async () => {
  const t = await countCall({}, 'x'.repeat(401), 'y'.repeat(8));
  assert.deepEqual(t, { inputTokens: 101, outputTokens: 2, estimated: true });
});

test('a countTokens that throws, or answers nonsense, falls back per text; one good count does not hide the other', async () => {
  const flaky = { countTokens: async (x: string): Promise<number> => { if (x === 'in') return 7; throw new Error('tokenizer down'); } };
  assert.deepEqual(await countCall(flaky, 'in', 'abcdefgh'), { inputTokens: 7, outputTokens: 2, estimated: true });
  for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
    const t = await countCall({ countTokens: async () => bad }, 'abcd', 'abcd');
    assert.deepEqual(t, { inputTokens: 1, outputTokens: 1, estimated: true }, String(bad));
  }
});

test('the same rule for the master chat measure: the model count, else chars / 4', async () => {
  assert.equal(await countOrEstimate({ countTokens: async () => 42 }, 'anything'), 42);
  assert.equal(await countOrEstimate(undefined, 'abcdefgh'), 2);
  assert.equal(await countOrEstimate({}, 'abcdefghi'), 3);
  assert.equal(await countOrEstimate({ countTokens: async () => { throw new Error('x'); } }, 'abcd'), 1);
  assert.equal(await countOrEstimate({ countTokens: async () => -5 }, 'abcdefgh'), 2);
  assert.equal(await countOrEstimate({ countTokens: async () => 0 }, 'abcdefgh'), 0, 'a real count of 0 is believed');
});

test('the master chat cap is min(the model input limit, jobs.context.maxTokens)', () => {
  assert.equal(resolveCapTokens(100_000, 128_000), 100_000);
  assert.equal(resolveCapTokens(100_000, 64_000), 64_000, 'the model is the smaller');
  assert.equal(resolveCapTokens(0, 128_000), 128_000, '0 for the setting means the model\'s limit alone');
  assert.equal(resolveCapTokens(100_000, undefined), 100_000);
  assert.equal(resolveCapTokens(0, undefined), undefined, 'no limit at all means no cap');
  assert.equal(resolveCapTokens(100_000, 0), 100_000, 'a model that reports 0 is not a limit');
  assert.equal(resolveCapTokens(-5, 90_000), 90_000);
  assert.equal(resolveCapTokens(Number.NaN, Number.POSITIVE_INFINITY), undefined);
  assert.equal(resolveCapTokens(100_000, 100_000), 100_000);
});

test('a content-filter refusal is NOT an admin budget block: raised as itself, no admin-budget report', async () => {
  const reports: ResilienceEvent[] = [];
  const filtered = new Error('The response was blocked by the content filter');
  const p = provider(async () => { throw filtered; }, reports);
  await assert.rejects(p.requestCompletion({ prompt: 'p', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'role' }), (e) => e === filtered);
  assert.ok(!reports.some((r) => r.subject === 'admin-budget-blocked'));
});
