// Mutant-killing tests for headless/src/routing.ts (mutation/REPORT.md): what goes to the CLI (checkout, model), what each step of a
// chain logs, records and reports, the decision cache's expiry, and the explicit probe's bookkeeping. Invented data only.
import '../../../extension/src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROBE_TTL_MS, ProbeBook, type ModelRole } from '../../../extension/src/models/roles';
import { DevelopmentModelMissingError, ModelUnavailableError, type DevelopmentChoice } from '../../../extension/src/models/routing';
import type { UsageRow } from '../../../extension/src/models/usage';
import type { ResilienceEvent } from '../../../extension/src/resilience/report';
import { probeByCalls, RoutedTransportProvider } from '../../src/routing';
import type { CompleteOptions, ModelTransport } from '../../src/transport';

const NOT_AVAILABLE = (m: string): Error => new Error(`the Copilot CLI exited with code 1: error: model '${m}' is not available`);

/** A fake CLI: `available` models answer; `fail` can make one model fail with any text. */
class Cli implements ModelTransport {
  calls: { prompt: string; options: CompleteOptions | undefined }[] = [];
  constructor(private readonly available: string[], private readonly fail: Record<string, string> = {}) {}
  async complete(prompt: string, options?: CompleteOptions): Promise<string> {
    this.calls.push({ prompt, options });
    const m = options?.model;
    if (m && this.fail[m]) throw new Error(this.fail[m]);
    if (m && !this.available.includes(m)) throw NOT_AVAILABLE(m);
    return `answer from ${m ?? 'default'}`;
  }
}

function rig(cli: ModelTransport, opts: { wanted?: (r: ModelRole) => string | undefined; choice?: DevelopmentChoice; usage?: boolean; now?: () => number } = {}) {
  const book = new ProbeBook(opts.now);
  const usage: UsageRow[] = [];
  const logs: string[] = [];
  const reports: ResilienceEvent[] = [];
  const asked: { wanted: string; tried: string[] }[] = [];
  const provider = new RoutedTransportProvider({
    transport: cli,
    book,
    wanted: opts.wanted ?? (() => undefined),
    decide: async (info) => (asked.push(info), opts.choice ?? 'stop'),
    ...(opts.usage === false ? {} : { usage: { record: (r: UsageRow) => void usage.push(r) } }),
    log: (m) => logs.push(m),
    report: { report: (e) => void reports.push(e) },
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { book, usage, logs, reports, asked, provider };
}

const ask = (extra: object) => ({ prompt: 'p', ...extra }) as never;

test('the checkout reaches the CLI only when it has a cwd; addDirs keep only strings', async () => {
  const cli = new Cli([]);
  const { provider } = rig(cli);
  await provider.requestCompletion(ask({ checkout: { cwd: '/w/repo', addDirs: ['/a', 3, '/b', null] } }));
  await provider.requestCompletion(ask({ checkout: { cwd: '/w/repo' } }));
  await provider.requestCompletion(ask({ checkout: { cwd: '/w/repo', addDirs: 'nope' } }));
  await provider.requestCompletion(ask({ checkout: { cwd: '' } }));
  await provider.requestCompletion(ask({ checkout: { cwd: 5 } }));
  await provider.requestCompletion(ask({ checkout: {} }));
  await provider.requestCompletion(ask({ checkout: null }));
  await provider.requestCompletion(ask({}));
  assert.deepEqual(cli.calls[0]!.options, { checkout: { cwd: '/w/repo', addDirs: ['/a', '/b'] } });
  assert.deepEqual(cli.calls[1]!.options, { checkout: { cwd: '/w/repo', addDirs: [] } });
  assert.deepEqual(cli.calls[2]!.options, { checkout: { cwd: '/w/repo', addDirs: [] } });
  for (const i of [3, 4, 5, 6, 7]) assert.deepEqual(cli.calls[i]!.options, {}, `call ${i}`);
});

test('a model goes out as --model only when one is named, and the checkout rides along with it', async () => {
  const cli = new Cli(['claude-haiku-4.5']);
  const { provider } = rig(cli);
  await provider.requestCompletion(ask({ modelRole: 'light', model: 'claude-haiku-4.5', checkout: { cwd: '/w' } }));
  assert.deepEqual(cli.calls[0]!.options, { checkout: { cwd: '/w', addDirs: [] }, model: 'claude-haiku-4.5' });
});

test('a transient failure that also says the model is not available is not repeated', async () => {
  const cli = new Cli([], { 'claude-haiku-5.5': 'HTTP 502 Bad Gateway: model claude-haiku-5.5 is not available', 'claude-haiku-4.5': "model 'claude-haiku-4.5' is not available (timed out)" });
  const { provider } = rig(cli);
  await assert.rejects(() => provider.requestCompletion(ask({ modelRole: 'summarize', model: 'claude-haiku-5.5' })), ModelUnavailableError);
  assert.equal(cli.calls.length, 2, 'one call per candidate, none repeated');
});

test('a repeat that worked is reported with the role as its stage and the model as its subject; a clean call leaves no report', async () => {
  let n = 0;
  const flaky: ModelTransport = { complete: async () => { if (++n === 1) throw new Error('HTTP 503 Service Unavailable'); return 'ok'; } };
  const a = rig(flaky);
  await a.provider.requestCompletion(ask({ modelRole: 'light', model: 'claude-haiku-4.5' }));
  assert.deepEqual(a.reports, [{ kind: 'model_transient', outcome: 'recovered', attempts: 2, subject: 'claude-haiku-4.5', via: 'retry', stage: 'light' }]);

  n = 0;
  const b = rig(flaky);
  await b.provider.requestCompletion(ask({}));
  assert.deepEqual(b.reports, [{ kind: 'model_transient', outcome: 'recovered', attempts: 2, via: 'retry', stage: 'development' }], 'no model: no subject; no role: development');

  const c = rig(new Cli([]));
  await c.provider.requestCompletion(ask({}));
  assert.deepEqual(c.reports, []);
});

test('the sidecar model is trimmed; blank and user-pick (any case) name no model', async () => {
  const cli = new Cli(['claude-haiku-5.5']);
  const { provider } = rig(cli);
  await provider.requestCompletion(ask({ model: '  claude-haiku-5.5  ', modelSource: 'repo' }));
  await provider.requestCompletion(ask({ model: ' User-Pick ' }));
  await provider.requestCompletion(ask({ model: '   ' }));
  await provider.requestCompletion(ask({ model: 7 }));
  assert.deepEqual(cli.calls.map((c) => c.options?.model), ['claude-haiku-5.5', undefined, undefined, undefined]);
});

test('a pinned model counts only when the source is a string naming a pin', async () => {
  const cli = new Cli(['claude-sonnet-5.5']);
  const { provider, usage } = rig(cli);
  await provider.requestCompletion(ask({ modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 5 }));
  assert.deepEqual(usage.map((u) => u.outcome), ['ok']);
});

test('a pinned model refused for another reason is raised as it is: not marked missing, nothing asked, nothing logged', async () => {
  const cli = new Cli(['claude-sonnet-5.5'], { 'claude-sonnet-5.5': 'you have exceeded your premium request allowance' });
  const r = rig(cli);
  await assert.rejects(() => r.provider.requestCompletion(ask({ modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'repo' })), /premium request/);
  assert.equal(r.book.isKnownMissing('claude-sonnet-5.5'), false);
  assert.deepEqual(r.asked, []);
  assert.deepEqual(r.logs, []);
});

test('a pinned model the CLI refuses is marked missing and logged: development says nothing about a default, another role does', async () => {
  const dev = rig(new Cli([]));
  await assert.rejects(() => dev.provider.requestCompletion(ask({ modelRole: 'development', model: 'my-pin', modelSource: 'prompt' })), DevelopmentModelMissingError);
  assert.equal(dev.book.isKnownMissing('my-pin'), true);
  assert.equal(dev.logs[0], '[jobs-models] development: pinned model my-pin is not available');
  assert.equal(dev.logs[1], '[jobs-models] development: my-pin is not available; the decision was stop');

  const light = rig(new Cli(['x']));
  const out = await light.provider.requestCompletion(ask({ modelRole: 'light', model: 'my-pin', modelSource: 'repo' }));
  assert.equal(out.text, 'answer from default');
  assert.equal(light.book.isKnownMissing('my-pin'), true);
  assert.equal(light.logs[0], "[jobs-models] light: pinned model my-pin is not available; using the CLI's default model");
  assert.deepEqual(light.asked, []);
  assert.deepEqual(light.usage.map((u) => [u.role, u.wanted, u.id, u.outcome]), [['light', 'my-pin', undefined, 'fell-back']]);
  assert.equal(light.reports.length, 1);
  assert.deepEqual([light.reports[0]!.kind, light.reports[0]!.via, light.reports[0]!.stage, light.reports[0]!.subject], ['model_fallback', 'cli-default', 'light', 'my-pin']);
});

test('the configured model is trimmed before it is asked for', async () => {
  const cli = new Cli(['claude-haiku-4.5']);
  const { provider } = rig(cli, { wanted: () => '  claude-haiku-4.5  ' });
  await provider.requestCompletion(ask({ modelRole: 'summarize' }));
  assert.equal(cli.calls[0]!.options?.model, 'claude-haiku-4.5');
});

test('a configured user-pick sends no model at all', async () => {
  const cli = new Cli([]);
  const { provider } = rig(cli, { wanted: () => ' USER-PICK ' });
  await provider.requestCompletion(ask({ modelRole: 'light' }));
  assert.equal(cli.calls[0]!.options?.model, undefined);
});

test('a chain step: skipped, missing and found are recorded in the probe; the log says what comes next; usage says fell-back after the first', async () => {
  const cli = new Cli(['claude-haiku-4.5']);
  const r = rig(cli);
  r.book.markMissing('claude-haiku-5.5');
  await r.provider.requestCompletion(ask({ modelRole: 'summarize', model: 'claude-haiku-5.5' }));
  const p = r.book.get('summarize')!;
  assert.deepEqual(p.steps, [
    { model: 'claude-haiku-5.5', result: 'skipped' },
    { model: 'claude-haiku-4.5', result: 'found', id: 'claude-haiku-4.5' },
  ]);
  assert.equal(p.status, 'fell-back');
  assert.deepEqual(r.logs, []);
  assert.deepEqual(r.usage.map((u) => [u.id, u.outcome]), [['claude-haiku-4.5', 'fell-back']]);
  assert.equal(r.book.isKnownMissing('claude-haiku-5.5'), true);
});

test('the first candidate answering is recorded ok, with no fallback log or report', async () => {
  const r = rig(new Cli(['claude-haiku-5.5']));
  await r.provider.requestCompletion(ask({ modelRole: 'summarize', model: 'claude-haiku-5.5' }));
  assert.deepEqual(r.usage.map((u) => [u.id, u.outcome]), [['claude-haiku-5.5', 'ok']]);
  assert.deepEqual([r.logs, r.reports], [[], []]);
});

test('every step down a non-development chain is reported: next-model while there is one, gave-up at the end', async () => {
  const at = 5000;
  const r = rig(new Cli([]), { now: () => at });
  await assert.rejects(() => r.provider.requestCompletion(ask({ modelRole: 'summarize', model: 'claude-haiku-5.5' })), (e: unknown) => e instanceof ModelUnavailableError && !(e instanceof DevelopmentModelMissingError) && e.role === 'summarize' && e.message === 'No summarize model is available in Copilot (tried claude-haiku-5.5, claude-haiku-4.5).' && e.tried.join() === 'claude-haiku-5.5,claude-haiku-4.5');
  assert.deepEqual(r.reports.map((e) => [e.kind, e.outcome, e.attempts, e.subject, e.via, e.stage]), [
    ['model_fallback', 'fell-back', 1, 'claude-haiku-5.5', 'next-model', 'summarize'],
    ['model_fallback', 'gave-up', 1, 'claude-haiku-4.5', 'none', 'summarize'],
  ]);
  assert.match(r.reports[0]!.sample ?? '', /model 'claude-haiku-5.5' is not available/);
  assert.deepEqual(r.logs, [
    '[jobs-models] summarize: claude-haiku-5.5 is not available in Copilot; trying claude-haiku-4.5',
    '[jobs-models] summarize: claude-haiku-4.5 is not available in Copilot',
  ]);
  assert.deepEqual(r.usage, [{ at, role: 'summarize', wanted: 'claude-haiku-5.5', outcome: 'failed' }]);
  assert.equal(r.book.get('summarize')?.status, 'missing');
});

test('a role with a one-model chain logs no "trying" and still reports gave-up', async () => {
  const r = rig(new Cli([]));
  await assert.rejects(() => r.provider.requestCompletion(ask({ modelRole: 'light', model: 'claude-haiku-4.5' })), ModelUnavailableError);
  assert.deepEqual(r.logs, ['[jobs-models] light: claude-haiku-4.5 is not available in Copilot']);
  assert.deepEqual(r.reports.map((e) => [e.outcome, e.via]), [['gave-up', 'none']]);
});

test('without a usage sink the failures and declines are still raised as themselves', async () => {
  const a = rig(new Cli([]), { usage: false });
  await assert.rejects(() => a.provider.requestCompletion(ask({ modelRole: 'summarize', model: 'claude-haiku-5.5' })), (e: unknown) => e instanceof ModelUnavailableError && !(e instanceof DevelopmentModelMissingError));
  const b = rig(new Cli([]), { usage: false });
  await assert.rejects(() => b.provider.requestCompletion(ask({ modelRole: 'development', model: 'claude-sonnet-5.5' })), DevelopmentModelMissingError);
});

test('development: the one candidate is not reported as a chain step; the decision is, and a decline is counted', async () => {
  const at = 9000;
  const r = rig(new Cli([], {}), { now: () => at });
  await assert.rejects(() => r.provider.requestCompletion(ask({ modelRole: 'development', model: 'claude-sonnet-5.5' })), DevelopmentModelMissingError);
  assert.deepEqual(r.reports.map((e) => [e.kind, e.outcome, e.via, e.stage, e.subject]), [['model_dev_decision', 'gave-up', 'ask', 'development', 'claude-sonnet-5.5']]);
  assert.deepEqual(r.logs, ['[jobs-models] development: claude-sonnet-5.5 is not available in Copilot', '[jobs-models] development: claude-sonnet-5.5 is not available; the decision was stop']);
  assert.deepEqual(r.usage, [{ at, role: 'development', wanted: 'claude-sonnet-5.5', outcome: 'declined' }]);
  assert.deepEqual(r.asked, [{ wanted: 'claude-sonnet-5.5', tried: ['claude-sonnet-5.5'] }]);
});

test('development, use-pick: the default model answers, once, recorded as a fall back with the decision reported', async () => {
  const cli = new Cli([]);
  const r = rig(cli, { choice: 'use-pick' });
  const out = await r.provider.requestCompletion(ask({ modelRole: 'development', model: 'claude-sonnet-5.5' }));
  assert.equal(out.text, 'answer from default');
  assert.deepEqual(cli.calls.map((c) => c.options?.model), ['claude-sonnet-5.5', undefined]);
  assert.deepEqual(r.usage.map((u) => [u.id, u.outcome]), [[undefined, 'fell-back']]);
  assert.equal(r.reports[0]!.outcome, 'fell-back');
  assert.match(r.reports[0]!.sample ?? '', /is not available/);
});

test('the decision is asked once per model name whatever its case, and again once the answer has expired', async () => {
  let now = 1000;
  const names = ['Claude-Sonnet-5.5', 'claude-sonnet-5.5', 'CLAUDE-SONNET-5.5'];
  let i = 0;
  const r = rig(new Cli([]), { now: () => now, wanted: () => names[i++ % names.length] });
  const go = () => assert.rejects(() => r.provider.requestCompletion(ask({ modelRole: 'development' })), DevelopmentModelMissingError);
  await go();
  await go();
  await go();
  assert.equal(r.asked.length, 1);
  now = 1000 + PROBE_TTL_MS - 1;
  await go();
  assert.equal(r.asked.length, 1, 'still standing just before the end');
  now = 1000 + PROBE_TTL_MS;
  await go();
  assert.equal(r.asked.length, 2, 'asked again at the end');
});

test('an unrecognised failure is recorded as failed once, with the id and the attempts it took', async () => {
  const at = 42;
  const cli = new Cli(['claude-haiku-5.5'], { 'claude-haiku-5.5': 'the Copilot CLI crashed: segfault' });
  const r = rig(cli, { now: () => at });
  await assert.rejects(() => r.provider.requestCompletion(ask({ modelRole: 'summarize', model: 'claude-haiku-5.5' })), /segfault/);
  assert.deepEqual(r.usage, [{ at, role: 'summarize', wanted: 'claude-haiku-5.5', id: 'claude-haiku-5.5', outcome: 'failed' }]);
  assert.deepEqual(r.reports, [{ kind: 'model_transient', outcome: 'gave-up', attempts: 1, subject: 'claude-haiku-5.5', via: 'none', stage: 'summarize', sample: 'the Copilot CLI crashed: segfault' }]);

  const timeouts = rig(new Cli(['claude-haiku-5.5'], { 'claude-haiku-5.5': 'the Copilot CLI did not answer within 300s' }));
  await assert.rejects(() => timeouts.provider.requestCompletion(ask({ modelRole: 'summarize', model: 'claude-haiku-5.5' })), /did not answer/);
  assert.deepEqual([timeouts.reports[0]!.attempts, timeouts.reports[0]!.via], [2, 'retry']);
});

test('probeByCalls: a first answer lifts a stale missing mark and is stored in the book', async () => {
  const book = new ProbeBook(() => 100);
  book.markMissing('claude-haiku-5.5');
  const cli = new Cli(['claude-haiku-5.5']);
  const probe = await probeByCalls(cli, 'summarize', 'claude-haiku-5.5', book, () => 100);
  assert.equal(book.isKnownMissing('claude-haiku-5.5'), false);
  assert.equal(book.get('summarize'), probe);
  assert.equal(probe.status, 'ok');
  assert.deepEqual(probe.steps, [{ model: 'claude-haiku-5.5', result: 'found', id: 'claude-haiku-5.5' }]);
  assert.equal(cli.calls.length, 1, 'stops at the first that answers');
  assert.equal(cli.calls[0]!.prompt, 'Reply with the single word OK.');
});

test('probeByCalls: a refused model is marked and reported as a fall back, any other failure is reported as a failure and not marked', async () => {
  const reports: ResilienceEvent[] = [];
  const book = new ProbeBook(() => 0);
  const long = `weird failure ${'y'.repeat(200)}`;
  const cli = new Cli(['claude-haiku-4.5'], { 'claude-haiku-4.5': long });
  const probe = await probeByCalls(cli, 'summarize', 'claude-haiku-5.5', book, () => 0, { report: (e) => void reports.push(e) });
  assert.equal(book.isKnownMissing('claude-haiku-5.5'), true);
  assert.equal(book.isKnownMissing('claude-haiku-4.5'), false);
  assert.deepEqual(probe.steps.map((s) => [s.model, s.result, s.note]), [
    ['claude-haiku-5.5', 'missing', 'not available'],
    ['claude-haiku-4.5', 'missing', long.slice(0, 120)],
  ]);
  assert.equal(probe.steps[1]!.note!.length, 120);
  assert.deepEqual(reports.map((e) => [e.kind, e.outcome, e.subject, e.via, e.stage]), [
    ['model_fallback', 'fell-back', 'claude-haiku-5.5', 'next-model', 'summarize'],
    ['model_transient', 'gave-up', 'claude-haiku-4.5', 'none', 'summarize'],
  ]);
  assert.equal(probe.status, 'missing');
});

test('probeByCalls: without a report sink, a failing probe still finishes, and a throwing sink does not break it', async () => {
  const book = new ProbeBook(() => 0);
  const p1 = await probeByCalls(new Cli([]), 'light', 'claude-haiku-4.5', book, () => 0);
  assert.equal(p1.status, 'missing');
  const p2 = await probeByCalls(new Cli([]), 'light', 'claude-haiku-4.5', book, () => 0, { report: () => { throw new Error('sink down'); } });
  assert.equal(p2.status, 'missing');
});
