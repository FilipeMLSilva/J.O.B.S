// The headless model routing over a fake Copilot CLI. The CLI has no model list, so the call is the probe.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProbeBook, PROBE_FAILED_TTL_MS, type ModelRole } from '../../extension/src/models/roles.js';
import { DevelopmentModelMissingError, ModelUnavailableError } from '../../extension/src/models/routing.js';
import type { UsageRow } from '../../extension/src/models/usage.js';
import { probeByCalls, RoutedTransportProvider } from './routing.js';
import type { ResilienceEvent } from '../../extension/src/resilience/report.js';
import { copilotArgs, type CompleteOptions, type ModelTransport } from './transport.js';

/** A fake CLI: the models in `available` answer; any other `--model` fails the way the CLI says an unknown model does. */
class FakeCli implements ModelTransport {
  calls: { model: string | undefined; prompt: string }[] = [];
  constructor(private readonly available: string[]) {}
  async complete(prompt: string, options?: CompleteOptions): Promise<string> {
    this.calls.push({ model: options?.model, prompt });
    if (options?.model && !this.available.includes(options.model)) throw new Error(`the Copilot CLI exited with code 1: error: model '${options.model}' is not available`);
    return `answer from ${options?.model ?? 'default'}`;
  }
}

function rig(available: string[], opts: { wanted?: Partial<Record<ModelRole, string>>; override?: string; approve?: boolean } = {}) {
  const cli = new FakeCli(available);
  const book = new ProbeBook();
  const usage: UsageRow[] = [];
  const logs: string[] = [];
  const asked: { wanted: string; tried: string[] }[] = [];
  const reports: ResilienceEvent[] = [];
  const provider = new RoutedTransportProvider({
    transport: cli,
    book,
    wanted: (r) => opts.wanted?.[r],
    override: opts.override,
    decide: async (info) => {
      asked.push(info);
      return opts.approve ? 'use-pick' : 'stop';
    },
    usage: { record: (r) => usage.push(r) },
    log: (m) => logs.push(m),
    report: { report: (e) => void reports.push(e) },
  });
  return { cli, book, usage, logs, asked, reports, provider };
}

const ask = (role: ModelRole, model: string, source = 'default') => ({ prompt: 'p', modelRole: role, model, modelSource: source });

test('every role goes out with its own --model; the argument list still carries the J16 no-tools flag', async () => {
  const r = rig(['claude-haiku-5.5', 'claude-haiku-4.5', 'claude-sonnet-5.5']);
  await r.provider.requestCompletion(ask('summarize', 'claude-haiku-5.5'));
  await r.provider.requestCompletion(ask('light', 'claude-haiku-4.5'));
  await r.provider.requestCompletion(ask('development', 'claude-sonnet-5.5', 'role'));
  assert.deepEqual(r.cli.calls.map((c) => c.model), ['claude-haiku-5.5', 'claude-haiku-4.5', 'claude-sonnet-5.5']);
  assert.ok(copilotArgs('claude-haiku-5.5').includes('--available-tools=none_such_tool'));
  assert.deepEqual(copilotArgs('claude-haiku-5.5').slice(-2), ['--model', 'claude-haiku-5.5']);
  assert.deepEqual(r.usage.map((u) => [u.role, u.outcome]), [['summarize', 'ok'], ['light', 'ok'], ['development', 'ok']]);
  assert.equal(r.book.get('summarize')?.status, 'ok');
});

test('summarize steps down the chain on "model not available", logs each step, and remembers what is missing', async () => {
  const r = rig(['claude-haiku-4.5']);
  const out = await r.provider.requestCompletion(ask('summarize', 'claude-haiku-5.5'));
  assert.equal(out.text, 'answer from claude-haiku-4.5');
  assert.deepEqual(r.cli.calls.map((c) => c.model), ['claude-haiku-5.5', 'claude-haiku-4.5']);
  assert.ok(r.logs.some((l) => /summarize: claude-haiku-5\.5 is not available in Copilot; trying claude-haiku-4\.5/.test(l)));
  assert.equal(r.book.get('summarize')?.status, 'fell-back');
  // the next call skips the models known to be missing: one call, not two
  r.cli.calls.length = 0;
  await r.provider.requestCompletion(ask('summarize', 'claude-haiku-5.5'));
  assert.deepEqual(r.cli.calls.map((c) => c.model), ['claude-haiku-4.5']);
});

test('summarize with nothing available fails with the tried list so the caller uses the template', async () => {
  const r = rig([]);
  await assert.rejects(() => r.provider.requestCompletion(ask('summarize', 'claude-haiku-5.5')), (e: unknown) => e instanceof ModelUnavailableError && e.tried.join() === 'claude-haiku-5.5,claude-haiku-4.5');
  const p = r.book.last('summarize')!;
  assert.equal(p.status, 'missing');
  assert.equal(p.expiresAt - p.probedAt, PROBE_FAILED_TTL_MS);
});

test('a missing development model asks once, and declining sends no other model anything', async () => {
  const r = rig(['claude-haiku-5.5', 'claude-haiku-4.5']);
  await assert.rejects(() => r.provider.requestCompletion(ask('development', 'claude-sonnet-5.5')), DevelopmentModelMissingError);
  assert.deepEqual(r.asked, [{ wanted: 'claude-sonnet-5.5', tried: ['claude-sonnet-5.5'] }]);
  assert.deepEqual(r.cli.calls.map((c) => c.model), ['claude-sonnet-5.5'], 'the only model asked is the development one');
  assert.equal(r.usage.at(-1)!.outcome, 'declined');
  const yes = rig([], { approve: true });
  const out = await yes.provider.requestCompletion(ask('development', 'claude-sonnet-5.5'));
  assert.equal(out.text, 'answer from default');
  assert.deepEqual(yes.cli.calls.map((c) => c.model), ['claude-sonnet-5.5', undefined]);
});

test('a failure that is not "model not available" is raised as it is, never taken for a missing model', async () => {
  const cli: ModelTransport = { complete: async () => Promise.reject(new Error('the Copilot CLI did not answer within 300s')) };
  const provider = new RoutedTransportProvider({ transport: cli, book: new ProbeBook(), wanted: () => undefined, decide: async () => 'stop', log: () => undefined });
  await assert.rejects(() => provider.requestCompletion(ask('summarize', 'claude-haiku-5.5')), /did not answer/);
});

test('jobs.headless.model overrides every role with no chain; jobs.models.<role> overrides the sidecar; a calls with no role names no model', async () => {
  const o = rig(['x'], { override: 'x' });
  await o.provider.requestCompletion(ask('development', 'claude-sonnet-5.5'));
  assert.deepEqual(o.cli.calls.map((c) => c.model), ['x']);
  const w = rig(['my-light'], { wanted: { light: 'my-light' } });
  await w.provider.requestCompletion(ask('light', 'claude-haiku-4.5'));
  assert.deepEqual(w.cli.calls.map((c) => c.model), ['my-light']);
  const none = rig([]);
  await none.provider.requestCompletion({ prompt: 'ping' });
  assert.deepEqual(none.cli.calls.map((c) => c.model), [undefined]);
  const pick = rig([], { wanted: { development: 'user-pick' } });
  await pick.provider.requestCompletion(ask('development', 'claude-sonnet-5.5'));
  assert.deepEqual(pick.cli.calls.map((c) => c.model), [undefined]);
});

test('M1: a pinned DEVELOPMENT model that the CLI refuses asks; declined sends nothing else, and a report names the cause', async () => {
  const r = rig([]);
  await assert.rejects(() => r.provider.requestCompletion(ask('development', 'my-private', 'repo')), DevelopmentModelMissingError);
  assert.deepEqual(r.cli.calls.map((c) => c.model), ['my-private'], 'no call to the CLI default, no call to anything else');
  assert.deepEqual(r.asked, [{ wanted: 'my-private', tried: ['my-private'] }]);
  assert.ok(r.logs.some((l) => /pinned model my-private is not available/.test(l)));
  assert.equal(r.usage.at(-1)!.outcome, 'declined');
  const dec = r.reports.filter((e) => e.kind === 'model_dev_decision');
  assert.equal(dec.length, 1);
  assert.equal(dec[0]!.outcome, 'gave-up');
  assert.equal(dec[0]!.via, 'ask');
  assert.match(dec[0]!.sample ?? '', /model 'my-private' is not available/, "the CLI's own wording is kept");
});

test('M1: a pinned development model, the person says use the default: the CLI default answers, once asked, and it is reported as a fallback', async () => {
  const r = rig([], { approve: true });
  const out = await r.provider.requestCompletion(ask('development', 'my-private', 'prompt'));
  assert.equal(out.text, 'answer from default');
  assert.deepEqual(r.cli.calls.map((c) => c.model), ['my-private', undefined]);
  assert.equal(r.asked.length, 1);
  await r.provider.requestCompletion(ask('development', 'my-private', 'prompt'));
  assert.equal(r.asked.length, 1, 'asked once per missing model, not once per call');
  assert.equal(r.reports.filter((e) => e.kind === 'model_dev_decision')[0]!.outcome, 'fell-back');
});

test('M1: a call with a pinned model and no role is development too', async () => {
  const r = rig([]);
  await assert.rejects(() => r.provider.requestCompletion({ prompt: 'p', model: 'my-private', modelSource: 'repo' }), DevelopmentModelMissingError);
  assert.equal(r.asked.length, 1);
});

test('a pinned model on a role that is not development may fall to the CLI default, and says so in a report with the raw text', async () => {
  const r = rig([]);
  const out = await r.provider.requestCompletion(ask('light', 'my-private', 'repo'));
  assert.equal(out.text, 'answer from default');
  assert.deepEqual(r.cli.calls.map((c) => c.model), ['my-private', undefined]);
  assert.equal(r.asked.length, 0);
  assert.ok(r.logs.some((l) => /pinned model my-private is not available/.test(l)));
  const rep = r.reports.find((e) => e.kind === 'model_fallback');
  assert.ok(rep, 'a fallback that leaves no report is silent degradation');
  assert.deepEqual([rep!.outcome, rep!.via, rep!.subject], ['fell-back', 'cli-default', 'my-private']);
  assert.match(rep!.sample ?? '', /is not available/);
});

test('M1(b): the raw CLI text of a refusal reaches the probe (sanitised) and a report; one the guess does not recognise is reported too', async () => {
  const cli: ModelTransport = {
    complete: async (_p, o) => {
      if (o?.model === 'claude-haiku-5.5') throw new Error('the Copilot CLI exited with code 1: error: model "claude-haiku-5.5" is not available for user jane.doe@acmecorp.com see https://ghe.acmecorp.com/help');
      if (o?.model === 'claude-haiku-4.5') throw new Error('the Copilot CLI exited with code 1: access to this model is restricted by your organisation');
      return 'OK';
    },
  };
  const reports: ResilienceEvent[] = [];
  const book = new ProbeBook();
  const p = await probeByCalls(cli, 'summarize', 'claude-haiku-5.5', book, Date.now, { report: (e) => void reports.push(e) });
  assert.equal(p.resolved, undefined, 'neither answered');
  assert.equal(p.rawErrors?.length, 2);
  assert.match(p.rawErrors![0]!, /model "claude-haiku-5.5" is not available/);
  assert.ok(!/jane\.doe|acmecorp/.test(p.rawErrors!.join(' ')), 'the probe record is sanitised');
  assert.match(p.rawErrors![1]!, /restricted by your organisation/);
  assert.deepEqual(reports.map((e) => e.kind), ['model_fallback', 'model_transient']);
  assert.match(reports[1]!.sample ?? '', /restricted by your organisation/);
});

test('an unrecognised CLI failure is reported with its raw text and still raised', async () => {
  const reports: ResilienceEvent[] = [];
  const cli: ModelTransport = { complete: async () => { throw new Error('the Copilot CLI exited with code 1: you have exceeded your premium request allowance'); } };
  const provider = new RoutedTransportProvider({ transport: cli, book: new ProbeBook(), wanted: () => undefined, decide: async () => 'stop', log: () => undefined, report: { report: (e) => void reports.push(e) } });
  await assert.rejects(() => provider.requestCompletion(ask('summarize', 'claude-haiku-5.5')), /premium request allowance/);
  assert.equal(reports.length, 1);
  assert.match(reports[0]!.sample ?? '', /premium request allowance/);
});

test('the explicit probe sends one text-only line to each candidate and records the first that answers', async () => {
  const cli = new FakeCli(['claude-haiku-4.5']);
  const book = new ProbeBook();
  const p = await probeByCalls(cli, 'summarize', 'claude-haiku-5.5', book);
  assert.equal(p.status, 'fell-back');
  assert.equal(p.resolved?.id, 'claude-haiku-4.5');
  assert.deepEqual(cli.calls.map((c) => c.model), ['claude-haiku-5.5', 'claude-haiku-4.5']);
  assert.equal(cli.calls[0]!.prompt, 'Reply with the single word OK.');
  assert.match(p.reason, /claude-haiku-5.5 is not available, so claude-haiku-4.5 is used/);
  assert.ok(book.isKnownMissing('claude-haiku-5.5'));
  const none = await probeByCalls(new FakeCli([]), 'development', 'claude-sonnet-5.5', new ProbeBook());
  assert.equal(none.status, 'missing');
  assert.equal(none.resolved, undefined);
});

test('the person is asked once per missing development model, not once per call', async () => {
  const r = rig([]);
  for (let i = 0; i < 3; i++) await assert.rejects(() => r.provider.requestCompletion(ask('development', 'claude-sonnet-5.5')), DevelopmentModelMissingError);
  assert.equal(r.asked.length, 1);
});

test('F5: a transient CLI failure (a 502, a dropped connection) is repeated once and reported as recovered; "not available" and other refusals are not repeated', async () => {
  const reports: ResilienceEvent[] = [];
  let n = 0;
  const flaky: ModelTransport = {
    complete: async () => {
      if (++n === 1) throw new Error('the Copilot CLI exited with code 1: HTTP 502 Bad Gateway');
      return 'answer';
    },
  };
  const provider = new RoutedTransportProvider({ transport: flaky, book: new ProbeBook(), wanted: () => undefined, decide: async () => 'stop', log: () => undefined, report: { report: (e) => void reports.push(e) } });
  const out = await provider.requestCompletion(ask('summarize', 'claude-haiku-5.5'));
  assert.equal(out.text, 'answer');
  assert.equal(n, 2);
  assert.deepEqual([reports[0]!.kind, reports[0]!.outcome, reports[0]!.attempts, reports[0]!.via], ['model_transient', 'recovered', 2, 'retry']);

  let refused = 0;
  const denied: ModelTransport = { complete: async () => { refused++; throw new Error('the Copilot CLI exited with code 1: you have exceeded your premium request allowance'); } };
  const p2 = new RoutedTransportProvider({ transport: denied, book: new ProbeBook(), wanted: () => undefined, decide: async () => 'stop', log: () => undefined });
  await assert.rejects(() => p2.requestCompletion(ask('summarize', 'claude-haiku-5.5')), /premium request/);
  assert.equal(refused, 1);

  let down = 0;
  const dead: ModelTransport = { complete: async () => { down++; throw new Error('the Copilot CLI did not answer within 300s'); } };
  const r3: ResilienceEvent[] = [];
  const p3 = new RoutedTransportProvider({ transport: dead, book: new ProbeBook(), wanted: () => undefined, decide: async () => 'stop', log: () => undefined, report: { report: (e) => void r3.push(e) } });
  await assert.rejects(() => p3.requestCompletion(ask('summarize', 'claude-haiku-5.5')), /did not answer/);
  assert.equal(down, 2, 'retry.model.attempts is 2 in all');
  assert.deepEqual([r3[0]!.outcome, r3[0]!.attempts], ['gave-up', 2]);
});
