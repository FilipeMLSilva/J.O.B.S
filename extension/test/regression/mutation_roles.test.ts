// Mutant-killing tests for models/roles.ts (mutation/REPORT.md): loose model matching and its ranks, the probe book's expiry
// edges, the probe's reason and TTL, and the "model not available" wording.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PROBE_FAILED_TTL_MS,
  PROBE_TTL_MS,
  ProbeBook,
  buildProbe,
  chainFor,
  describeProbe,
  isExplicitPin,
  isModelRole,
  isModelUnavailableError,
  matchModel,
  type ProbeStep,
  type RoleProbe,
} from '../../src/models/roles';

test('isModelRole accepts exactly the three roles', () => {
  for (const r of ['summarize', 'light', 'development']) assert.equal(isModelRole(r), true, r);
  for (const r of ['Development', 'dev', '', undefined, null, 3, {}]) assert.equal(isModelRole(r), false, String(r));
});

test('isExplicitPin: only a repo or prompt pin counts', () => {
  assert.equal(isExplicitPin('repo'), true);
  assert.equal(isExplicitPin('prompt'), true);
  assert.equal(isExplicitPin('role'), false);
  assert.equal(isExplicitPin('default'), false);
  assert.equal(isExplicitPin(undefined), false);
});

test('chainFor: wanted first, fallbacks after, no repeats, no blank wanted', () => {
  assert.deepEqual(chainFor('summarize', 'claude-haiku-5.5'), ['claude-haiku-5.5', 'claude-haiku-4.5']);
  assert.deepEqual(chainFor('summarize', 'grok-4.7'), ['grok-4.7']);
  assert.deepEqual(chainFor('summarize', ''), []);
  assert.deepEqual(chainFor('development', 'x'), ['x']);
  assert.deepEqual(chainFor('light', ''), []);
});

test('matchModel: case and punctuation do not matter, in id, family and name', () => {
  assert.equal(matchModel([{ id: 'a', name: 'Grok 4.7' }], 'GROK-4.7')?.id, 'a');
  assert.equal(matchModel([{ id: 'GROK-4.7' }], 'grok 4.7')?.id, 'GROK-4.7');
  assert.equal(matchModel([{ id: 'a', family: 'Grok_4.7' }], 'grok4.7')?.id, 'a');
  assert.equal(matchModel([{ id: 'x' }], ''), undefined);
  assert.equal(matchModel([{ id: 'x' }], ' - '), undefined);
});

test('matchModel: a model that is not the wanted one is not found, and a longer version is not the same version', () => {
  assert.equal(matchModel([{ id: 'claude-haiku-4.5' }], 'grok-4.7'), undefined);
  assert.equal(matchModel([{ id: 'zzz' }, { id: '', family: undefined, name: '' }], 'grok'), undefined);
  assert.equal(matchModel([], 'grok'), undefined);
  assert.equal(matchModel([{ id: 'grok-4.70' }], 'grok-4.7'), undefined, 'prefix then a digit');
  assert.equal(matchModel([{ id: 'x-grok-4.70' }], 'grok-4.7'), undefined, 'contained then a digit');
  assert.equal(matchModel([{ id: 'grok-4.7-fast' }], 'grok-4.7')?.id, 'grok-4.7-fast');
  assert.equal(matchModel([{ id: 'x-grok-4.7-fast' }], 'grok-4.7')?.id, 'x-grok-4.7-fast');
  assert.equal(matchModel([{ id: 'x-grok-4.7' }], 'grok-4.7')?.id, 'x-grok-4.7');
});

test('matchModel: exact beats prefix beats contained, whatever the list order; a tie keeps the first', () => {
  const contained = { id: 'a-grok47' };
  const prefix = { id: 'grok47-fast' };
  const exact = { id: 'grok47' };
  assert.equal(matchModel([contained, prefix], 'grok47'), prefix);
  assert.equal(matchModel([prefix, contained], 'grok47'), prefix);
  assert.equal(matchModel([contained, prefix, exact], 'grok47'), exact);
  assert.equal(matchModel([exact, prefix, contained], 'grok47'), exact);
  const first = { id: 'one', family: 'grok47' };
  const second = { id: 'two', family: 'grok47' };
  assert.equal(matchModel([first, second], 'grok47'), first);
  assert.equal(matchModel([{ id: 'zz', name: 'grok47-fast', family: 'grok47' }], 'grok47')?.id, 'zz', 'the best field of one model');
});

function probe(over: Partial<RoleProbe> = {}): RoleProbe {
  return { role: 'summarize', wanted: 'grok-4.7', chain: ['grok-4.7'], steps: [], probedAt: 0, expiresAt: 1, status: 'ok', reason: '', ...over };
}

test('describeProbe: exact text for resolved, differently resolved, none and with a reason', () => {
  assert.equal(describeProbe(probe({ resolved: { id: 'grok-4.7', wanted: 'grok-4.7', step: 0 } })), 'summarize: grok-4.7');
  assert.equal(describeProbe(probe({ resolved: { id: 'GROK-4.7', wanted: 'grok-4.7', step: 0 } })), 'summarize: GROK-4.7', 'case only');
  assert.equal(describeProbe(probe({ wanted: 'GROK-4.7', resolved: { id: 'grok-4.7', wanted: 'x', step: 0 } })), 'summarize: grok-4.7');
  assert.equal(describeProbe(probe({ resolved: { id: 'grok-4.6', wanted: 'grok-4.6', step: 1 }, reason: 'grok-4.7 is not available, so grok-4.6 is used' })), 'summarize: grok-4.6 (wanted grok-4.7). grok-4.7 is not available, so grok-4.6 is used');
  assert.equal(describeProbe(probe({ status: 'missing', reason: 'x is not available' })), 'summarize: none available. x is not available');
  assert.equal(describeProbe(probe({ role: 'light' })), 'light: none available');
});

test('ProbeBook.get: a probe is current until its expiry instant, last() still shows it', () => {
  let now = 1000;
  const book = new ProbeBook(() => now);
  const p = probe({ expiresAt: 2000 });
  book.set(p);
  assert.equal(book.get('summarize'), p);
  now = 1999;
  assert.equal(book.get('summarize'), p);
  now = 2000;
  assert.equal(book.get('summarize'), undefined, 'expired at the instant');
  assert.equal(book.last('summarize'), p);
  assert.equal(book.get('light'), undefined);
});

test('ProbeBook.all: in the roles order, only roles that were probed', () => {
  const book = new ProbeBook(() => 0);
  book.set(probe({ role: 'development' }));
  book.set(probe({ role: 'summarize' }));
  assert.deepEqual(book.all().map((p) => p.role), ['summarize', 'development']);
});

test('ProbeBook missing marks: known missing for twice the failed TTL, case and punctuation ignored, found and clear lift it', () => {
  let now = 10_000;
  const book = new ProbeBook(() => now);
  assert.equal(book.isKnownMissing('grok-4.7'), false);
  book.markMissing('Grok 4.7');
  assert.equal(book.isKnownMissing('grok-4.7'), true);
  now = 10_000 + PROBE_FAILED_TTL_MS * 2 - 1;
  assert.equal(book.isKnownMissing('grok-4.7'), true, 'just before the end');
  now = 10_000 + PROBE_FAILED_TTL_MS * 2;
  assert.equal(book.isKnownMissing('grok-4.7'), false, 'at the end');
  now = 10_000 + PROBE_FAILED_TTL_MS * 2 - 1;
  assert.equal(book.isKnownMissing('grok-4.7'), false, 'the expired mark was deleted, not just ignored');

  now = 0;
  book.markMissing('a');
  book.markMissing('b');
  book.markFound('A');
  assert.equal(book.isKnownMissing('a'), false);
  assert.equal(book.isKnownMissing('b'), true);
  book.set(probe({ expiresAt: 5 }));
  book.clear();
  assert.equal(book.isKnownMissing('b'), false);
  assert.equal(book.last('summarize'), undefined);
});

const step = (model: string, result: ProbeStep['result'], extra: Partial<ProbeStep> = {}): ProbeStep => ({ model, result, ...extra });

test('buildProbe: the wanted model found is ok, with no reason and the long TTL', () => {
  const p = buildProbe('summarize', 'a', ['a', 'b'], [step('a', 'found', { id: 'a-id' })], 100);
  assert.equal(p.status, 'ok');
  assert.equal(p.reason, '');
  assert.deepEqual(p.resolved, { id: 'a-id', wanted: 'a', step: 0 });
  assert.equal(p.expiresAt, 100 + PROBE_TTL_MS);
  assert.equal(p.probedAt, 100);
  assert.equal('rawErrors' in p, false);
  assert.equal(buildProbe('summarize', 'a', ['a', 'b'], [step('a', 'found'), step('b', 'missing')], 0).reason, '', 'a later step that was never needed adds nothing');
  assert.equal(buildProbe('summarize', 'a', ['a'], [step('a', 'found')], 0).resolved?.id, 'a', 'no id: the model name');
});

test('buildProbe: a fallback says what was skipped and why, and only what came before the hit', () => {
  const steps = [step('a', 'missing'), step('b', 'skipped'), step('c', 'found', { id: 'c-id' }), step('d', 'missing')];
  const p = buildProbe('summarize', 'a', ['a', 'b', 'c', 'd'], steps, 5);
  assert.equal(p.status, 'fell-back');
  assert.equal(p.reason, 'a is not available; b was missing a moment ago, so c is used');
  assert.deepEqual(p.resolved, { id: 'c-id', wanted: 'c', step: 2 });
  assert.equal(p.expiresAt, 5 + PROBE_TTL_MS);
  const first = buildProbe('summarize', 'a', ['a', 'b'], [step('a', 'missing'), step('b', 'found')], 0);
  assert.equal(first.reason, 'a is not available, so b is used');
});

test('buildProbe: nothing found is missing, lists every step, and is probed again sooner', () => {
  const p = buildProbe('light', 'a', ['a', 'b'], [step('a', 'missing'), step('b', 'skipped')], 7);
  assert.equal(p.status, 'missing');
  assert.equal(p.reason, 'a is not available; b was missing a moment ago');
  assert.equal(p.resolved, undefined);
  assert.equal(p.expiresAt, 7 + PROBE_FAILED_TTL_MS);
  assert.equal(buildProbe('light', 'a', [], [], 7).reason, '');
});

test('buildProbe: raw errors keep only the steps that have text', () => {
  const p = buildProbe('light', 'a', ['a', 'b', 'c'], [step('a', 'missing', { raw: 'model a not available' }), step('b', 'missing'), step('c', 'missing', { raw: '' })], 0);
  assert.deepEqual(p.rawErrors, ['model a not available']);
});

test('isModelUnavailableError: the wordings seen, in both orders, and not unrelated errors', () => {
  for (const t of [
    'model grok-4.7 is not available',
    'The model "x" does not exist',
    'unknown model',
    'Not found: the requested model',
    'unsupported by this model',
    'invalid for model gpt',
    'MODEL has no access',
    'model xyz not accessible',
    'model was not enabled',
  ]) assert.equal(isModelUnavailableError(t), true, t);
  for (const t of ['network timeout', 'rate limit exceeded', 'not available', 'model', 'model\nnot available', 'unknown\nmodel', `unknown ${'x'.repeat(40)} model`, `model ${'x'.repeat(79)} unavailable`]) assert.equal(isModelUnavailableError(t), false, t);
  assert.equal(isModelUnavailableError(`model ${'x'.repeat(78)} unavailable`), true, 'within 80');
  assert.equal(isModelUnavailableError(`unknown ${'x'.repeat(39)}model`), true, 'within 40');
});
