// Model roles, loose matching, probing with an expiry, and the editor's routing over a fake `vscode.lm`.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { RoutedLmProvider, DevelopmentModelMissingError, ModelUnavailableError, type DevelopmentChoice, type LmModelHandle, type RoutingDeps } from './routing.js';
import { DEFAULT_MODELS, FALLBACKS, MODEL_ROLES, PROBE_FAILED_TTL_MS, PROBE_TTL_MS, ProbeBook, chainFor, isModelUnavailableError, matchModel, type ModelRole } from './roles.js';
import { describeModelsStatus, emptyStatus, statusFromProbes } from './status.js';
import type { ResilienceEvent } from '../resilience/report.js';
import { UsageLog, type UsageRow } from './usage.js';
import { clearItemStop, stopItem } from '../control/itemStops.js';
import { forTicket } from '../projects/projects.js';

const root = join(__dirname, '..', '..', '..');

test('the built-in defaults here are the ones in the Rust models.json defaults', () => {
  const rust = readFileSync(join(root, 'jobs-expose', 'src', 'config.rs'), 'utf8');
  // The ids are the arms of `default_role_model` (`"summarize" => "…"`, `"light" => "…"`, `_ => "…"` for development).
  const arm = (pat: string) => new RegExp(`${pat} => "([^"]+)"`).exec(rust)?.[1] ?? '';
  const ids = ['"summarize"', '"light"', '_'].map(arm);
  assert.deepEqual(ids, [DEFAULT_MODELS.summarize, DEFAULT_MODELS.light, DEFAULT_MODELS.development]);
});

test('matchModel finds a model loosely by family, name or id, and not a neighbouring version', () => {
  const models = [
    { id: 'copilot-auto', family: 'auto', name: 'Auto' },
    { id: 'x-123', family: 'grok-4.6', name: 'Grok 4.6' },
    { id: 'y-456', family: 'Grok-4.7-Fast', name: 'Grok 4.7 Fast' },
    { id: 'claude-haiku-4.5', family: 'claude-haiku-4.5', name: 'Claude Haiku 4.5' },
    { id: 'z', family: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
    { id: 'q', family: 'grok-4.70', name: 'Grok 4.70' },
  ];
  assert.equal(matchModel(models, 'grok-4.7')?.id, 'y-456');
  assert.equal(matchModel(models, 'GROK 4.6')?.id, 'x-123');
  assert.equal(matchModel(models, 'claude-haiku-4.5')?.id, 'claude-haiku-4.5');
  assert.equal(matchModel(models, 'sonnet-5.5')?.id, 'z');
  assert.equal(matchModel(models, 'grok-4.8'), undefined);
  assert.equal(matchModel(models, ''), undefined);
  assert.equal(matchModel(models.slice(0, 1), 'claude-haiku-4.5'), undefined);
  // 4.7 must not be satisfied by 4.70
  assert.equal(matchModel([models[5]!], 'grok-4.7'), undefined);
});

test('the fallback chains: summarize and light step down to the older Haiku; development has no seed (its family is read from the live list)', () => {
  assert.deepEqual(chainFor('summarize', 'claude-haiku-5.5'), ['claude-haiku-5.5', 'claude-haiku-4.5']);
  assert.deepEqual(chainFor('summarize', 'my-model'), ['my-model']);
  assert.deepEqual(chainFor('light', 'claude-haiku-5.5'), ['claude-haiku-5.5', 'claude-haiku-4.5']);
  assert.deepEqual(chainFor('development', 'claude-sonnet-5.5'), ['claude-sonnet-5.5']);
  assert.deepEqual(FALLBACKS.development, []);
});

test('a CLI error that says the model is not available is told from other failures', () => {
  assert.ok(isModelUnavailableError("error: model 'grok-4.7' is not available"));
  assert.ok(isModelUnavailableError('Unknown model: grok-4.7'));
  assert.ok(isModelUnavailableError('the Copilot CLI exited with code 1: invalid model "x"'));
  assert.ok(!isModelUnavailableError('the Copilot CLI did not answer within 300s'));
  assert.ok(!isModelUnavailableError('the Copilot CLI exited with code 1: not logged in'));
});

// ---- a fake `vscode.lm` ------------------------------------------------------------------------------------------

interface Rig {
  provider: RoutedLmProvider;
  book: ProbeBook;
  sent: { id: string; prompt: string }[];
  logs: string[];
  warns: string[];
  usage: UsageRow[];
  asked: { wanted: string; available: string[] }[];
  reports: ResilienceEvent[];
  clock: { t: number };
}

function rig(listed: { id: string; family?: string; name?: string }[], opts: { setting?: Partial<Record<ModelRole, string>>; choice?: DevelopmentChoice; picked?: string; answers?: Record<string, string[]> } = {}): Rig {
  const sent: Rig['sent'] = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const usage: UsageRow[] = [];
  const asked: Rig['asked'] = [];
  const reports: ResilienceEvent[] = [];
  const clock = { t: 1_000_000 };
  const handle = (m: { id: string; family?: string; name?: string }): LmModelHandle => ({
    ...m,
    send: async (prompt) => {
      sent.push({ id: m.id, prompt });
      const q = opts.answers?.[m.id];
      return q ? (q.shift() ?? '') : `answer from ${m.id}`;
    },
  });
  const book = new ProbeBook(() => clock.t);
  const deps: RoutingDeps = {
    lm: { list: async () => listed.map(handle), pick: async () => (opts.picked ? handle({ id: opts.picked }) : undefined) },
    settings: { wanted: (r) => opts.setting?.[r] },
    decide: {
      askMissing: async (info) => {
        asked.push(info);
        return opts.choice ?? 'stop';
      },
    },
    book,
    usage: { record: (r) => usage.push(r) },
    log: (m) => logs.push(m),
    warnOnce: (_k, m) => warns.push(m),
    report: { report: (e) => void reports.push(e) },
    now: () => clock.t,
  };
  return { provider: new RoutedLmProvider(deps), book, sent, logs, warns, usage, asked, reports, clock };
}

const FULL = [
  { id: 'grok-4.7-id', family: 'grok-4.7', name: 'Grok 4.7' },
  { id: 'grok-4.6-id', family: 'grok-4.6', name: 'Grok 4.6' },
  { id: 'haiku-id', family: 'claude-haiku-4.5', name: 'Claude Haiku 4.5' },
  { id: 'sonnet-id', family: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' },
];

test('each role asks its own model, and the exact id found is recorded', async () => {
  const r = rig(FULL);
  await r.provider.requestCompletion({ prompt: 'p1', modelRole: 'summarize', model: 'grok-4.7', modelSource: 'default' });
  await r.provider.requestCompletion({ prompt: 'p2', modelRole: 'light', model: 'claude-haiku-4.5', modelSource: 'default' });
  await r.provider.requestCompletion({ prompt: 'p3', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'role' });
  assert.deepEqual(r.sent.map((s) => s.id), ['grok-4.7-id', 'haiku-id', 'sonnet-id']);
  assert.deepEqual(r.usage.map((u) => [u.role, u.id, u.outcome]), [['summarize', 'grok-4.7-id', 'ok'], ['light', 'haiku-id', 'ok'], ['development', 'sonnet-id', 'ok']]);
  assert.equal(r.book.get('summarize')?.resolved?.id, 'grok-4.7-id');
  assert.equal(r.book.get('summarize')?.status, 'ok');
});

test('summarize falls back Haiku 5.5 -> the older Haiku, each step logged, then fails so the template is used', async () => {
  const no55 = rig(FULL.slice(1));
  await no55.provider.requestCompletion({ prompt: 'p', modelRole: 'summarize', model: 'claude-haiku-5.5', modelSource: 'default' });
  assert.equal(no55.sent[0]!.id, 'haiku-id');
  assert.ok(no55.logs.some((l) => /summarize: claude-haiku-5\.5 is not available/.test(l)));
  assert.equal(no55.book.get('summarize')?.status, 'fell-back');
  assert.match(no55.book.get('summarize')!.reason, /claude-haiku-5\.5 is not available, so haiku-id is used/);
  assert.equal(no55.usage[0]!.outcome, 'fell-back');

  const none = rig([FULL[3]!]);
  await assert.rejects(() => none.provider.requestCompletion({ prompt: 'p', modelRole: 'summarize', model: 'claude-haiku-5.5', modelSource: 'default' }), (e: unknown) => e instanceof ModelUnavailableError && e.role === 'summarize' && e.tried.length === 2);
  assert.equal(none.sent.length, 0);
  assert.equal(none.usage[0]!.outcome, 'failed');
});

test('a missing development model asks, never downgrades, and stop sends nothing', async () => {
  const r = rig([FULL[0]!, FULL[1]!, FULL[2]!], { picked: 'whatever-the-picker-has' });
  await assert.rejects(() => r.provider.requestCompletion({ prompt: 'write code', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'default' }), DevelopmentModelMissingError);
  assert.equal(r.asked.length, 1);
  assert.equal(r.asked[0]!.wanted, 'claude-sonnet-5.5');
  assert.equal(r.sent.length, 0, 'not even Haiku or Grok was used');
  assert.equal(r.usage[0]!.outcome, 'declined');

  const yes = rig([FULL[0]!], { choice: 'use-pick', picked: 'picker-model' });
  const out = await yes.provider.requestCompletion({ prompt: 'write code', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'default' });
  assert.equal(out.text, 'answer from picker-model');
  assert.equal(yes.usage[0]!.outcome, 'fell-back');
});

test('A background caller (noQuestions) with the development model missing is refused, not asked; an answer the person gave stands', async () => {
  const r = rig([FULL[0]!, FULL[1]!, FULL[2]!], { picked: 'picker-model', choice: 'use-pick' });
  await assert.rejects(() => r.provider.requestCompletion({ prompt: 'review', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'default', noQuestions: true }), DevelopmentModelMissingError);
  assert.equal(r.asked.length, 0, 'no modal');
  assert.equal(r.warns.length, 0, 'no notice either');
  assert.equal(r.sent.length, 0);
  // The person answered the question elsewhere (a foreground call): a background call uses that answer, still asking nothing.
  await r.provider.requestCompletion({ prompt: 'write code', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'default' });
  assert.equal((await r.provider.requestCompletion({ prompt: 'review', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'default', noQuestions: true })).text, 'answer from picker-model');
  assert.equal(r.asked.length, 1);
});

test('M1: a pinned DEVELOPMENT model that is missing asks, never downgrades quietly, and a report says why', async () => {
  const r = rig(FULL, { picked: 'picker-model' });
  await assert.rejects(() => r.provider.requestCompletion({ prompt: 'p', modelRole: 'development', model: 'my-private-model', modelSource: 'repo' }), DevelopmentModelMissingError);
  assert.equal(r.sent.length, 0, 'not even the picker model was used');
  assert.deepEqual(r.asked.map((a) => a.wanted), ['my-private-model']);
  assert.equal(r.warns.length, 0, 'a question, not a toast');
  assert.equal(r.usage.at(-1)!.outcome, 'declined');
  const dec = r.reports.filter((e) => e.kind === 'model_dev_decision');
  assert.equal(dec.length, 1);
  assert.deepEqual([dec[0]!.outcome, dec[0]!.via, dec[0]!.subject], ['gave-up', 'ask', 'my-private-model']);
  assert.match(dec[0]!.sample ?? '', /no Copilot model matches "my-private-model"/);
});

test('M1: a pinned development model, the person says use my pick: the picker answers, asked once', async () => {
  const r = rig(FULL, { picked: 'picker-model', choice: 'use-pick' });
  for (let i = 0; i < 2; i++) assert.equal((await r.provider.requestCompletion({ prompt: 'p', modelRole: 'development', model: 'my-private-model', modelSource: 'prompt' })).text, 'answer from picker-model');
  assert.equal(r.asked.length, 1);
  assert.equal(r.reports.filter((e) => e.kind === 'model_dev_decision')[0]!.outcome, 'fell-back');
});

test('M1: a call with a pinned model and no role is development too', async () => {
  const r = rig(FULL, { picked: 'picker-model' });
  await assert.rejects(() => r.provider.requestCompletion({ prompt: 'p', model: 'my-private-model', modelSource: 'repo' }), DevelopmentModelMissingError);
});

test('a model pinned on a role that is not development that is missing uses their own pick, says so once, and writes a report', async () => {
  const r = rig(FULL, { picked: 'picker-model' });
  for (let i = 0; i < 2; i++) await r.provider.requestCompletion({ prompt: 'p', modelRole: 'light', model: 'my-private-model', modelSource: 'repo' });
  assert.deepEqual(r.sent.map((s) => s.id), ['picker-model', 'picker-model']);
  assert.equal(r.warns.length, 2, 'the host dedupes the notice; the provider asks each time');
  assert.ok(r.warns[0]!.includes('my-private-model'));
  assert.equal(r.asked.length, 0);
  const fb = r.reports.filter((e) => e.kind === 'model_fallback');
  assert.equal(fb.length, 2, 'a fallback that leaves no report is silent degradation');
  assert.deepEqual([fb[0]!.outcome, fb[0]!.via], ['fell-back', 'picker-model']);
});

test('M1(b): what vscode.lm said is kept (sanitised) in the probe and in a report; a failed send reports its raw text', async () => {
  const r = rig(FULL.slice(1));
  const [probe] = await r.provider.probeAll(['summarize']);
  assert.match(probe!.rawErrors?.[0] ?? '', /no Copilot model matches "claude-haiku-5\.5"/);
  const status = statusFromProbes([probe!], () => 'grok-4.7', { summarize: 0, light: 0, development: 0, plan: 0 }, 4000);
  assert.match(describeModelsStatus(status.roles.length ? status : status).join('\n'), /The refusal said: "no Copilot model matches/);

  const err = Object.assign(new Error('Request blocked by jane.doe@acmecorp.com policy'), { code: 'Blocked' });
  const bad = rig(FULL, {});
  const send = bad.provider as unknown as { deps: RoutingDeps };
  const list = await send.deps.lm.list();
  list[0]!.send = async () => {
    throw err;
  };
  send.deps.lm.list = async () => list;
  await assert.rejects(() => bad.provider.requestCompletion({ prompt: 'p', modelRole: 'summarize', model: 'grok-4.7', modelSource: 'default' }), /Request blocked/);
  const failed = bad.reports.find((e) => e.kind === 'model_transient');
  assert.ok(failed);
  assert.match(failed!.sample ?? '', /^Blocked: Request blocked by/);
});

test('jobs.models.<role> overrides the sidecar, and user-pick hands the choice to the picker; Auto is never a role model', async () => {
  const r = rig([...FULL, { id: 'auto', family: 'auto', name: 'Auto' }], { setting: { light: 'grok-4.6', development: 'user-pick' }, picked: 'picker-model' });
  await r.provider.requestCompletion({ prompt: 'a', modelRole: 'light', model: 'claude-haiku-4.5', modelSource: 'default' });
  await r.provider.requestCompletion({ prompt: 'b', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'default' });
  assert.deepEqual(r.sent.map((s) => s.id), ['grok-4.6-id', 'picker-model']);
  const onlyAuto = rig([{ id: 'auto', family: 'auto', name: 'Auto' }]);
  await assert.rejects(() => onlyAuto.provider.requestCompletion({ prompt: 'a', modelRole: 'light', model: 'claude-haiku-4.5', modelSource: 'default' }), ModelUnavailableError);
});

test('a call with no role and no model (the wizard probe) uses the user pick, as before', async () => {
  const r = rig(FULL, { picked: 'picker-model' });
  const out = await r.provider.requestCompletion({ prompt: 'ping' });
  assert.equal(out.text, 'answer from picker-model');
  assert.equal(r.usage.length, 0);
});

test('J13: an empty answer is asked for again, and three blanks fail rather than hand back nothing', async () => {
  const again = rig(FULL, { answers: { 'grok-4.7-id': ['', '  ', 'real'] } });
  assert.equal((await again.provider.requestCompletion({ prompt: 'p', modelRole: 'summarize', model: 'grok-4.7', modelSource: 'default' })).text, 'real');
  const blank = rig(FULL, { answers: { 'grok-4.7-id': ['', '', ''] } });
  await assert.rejects(() => blank.provider.requestCompletion({ prompt: 'p', modelRole: 'summarize', model: 'grok-4.7', modelSource: 'default' }), /no assistant output/);
  assert.equal(blank.usage[0]!.outcome, 'failed');
});

test('a probe expires: after its time the next call probes again, and a changed model list is noticed', async () => {
  const listed = [...FULL];
  const r = rig(listed);
  const call = () => r.provider.requestCompletion({ prompt: 'p', modelRole: 'summarize', model: 'grok-4.7', modelSource: 'default' });
  await call();
  const first = r.book.get('summarize')!;
  assert.equal(first.expiresAt - first.probedAt, PROBE_TTL_MS);
  r.clock.t += PROBE_TTL_MS + 1;
  assert.equal(r.book.get('summarize'), undefined, 'expired');
  assert.ok(r.book.last('summarize'), 'still shown, marked expired');
  listed.shift(); // Grok 4.7 goes away
  await call();
  assert.equal(r.sent.at(-1)!.id, 'grok-4.6-id');
  assert.equal(r.book.get('summarize')!.status, 'fell-back');
  // a role that found nothing is looked at again sooner
  const none = rig([]);
  await none.provider.probeAll(['light']);
  const p = none.book.last('light')!;
  assert.equal(p.status, 'missing');
  assert.equal(p.expiresAt - p.probedAt, PROBE_FAILED_TTL_MS);
});

test('probeAll reports every role and never throws, even when the list fails', async () => {
  const r = rig(FULL);
  const probes = await r.provider.probeAll();
  assert.deepEqual(probes.map((p) => [p.role, p.resolved?.id]), [['summarize', 'haiku-id'], ['light', 'haiku-id'], ['development', 'sonnet-id'], ['plan', 'sonnet-id']]);
  const broken = new RoutedLmProvider({
    lm: { list: async () => Promise.reject(new Error('lm down')), pick: async () => undefined },
    settings: { wanted: () => undefined },
    decide: { askMissing: async () => 'stop' },
    book: new ProbeBook(),
    log: () => undefined,
  });
  const out = await broken.probeAll();
  assert.ok(out.every((p) => p.status === 'missing'));
});

test('the status the views read: wanted, resolved id, probe time, why it fell back, requests today', () => {
  assert.ok(emptyStatus().roles.every((x) => x.status === 'not-probed'));
  const book = new ProbeBook(() => 5_000_000);
  const r = rig(FULL.slice(1));
  void r;
  const probe = {
    role: 'summarize' as const,
    wanted: 'claude-haiku-5.5',
    chain: ['claude-haiku-5.5', 'claude-haiku-4.5'],
    resolved: { id: 'haiku-id', wanted: 'claude-haiku-4.5', step: 1 },
    steps: [],
    probedAt: 5_000_000 - 120_000,
    expiresAt: 5_000_000 + 1,
    status: 'fell-back' as const,
    reason: 'claude-haiku-5.5 is not available, so claude-haiku-4.5 is used',
  };
  book.set(probe);
  const s = statusFromProbes(book.all(), (x) => DEFAULT_MODELS[x], { summarize: 2, light: 0, development: 5, plan: 0 }, 4000);
  const lines = describeModelsStatus(s, 5_000_000);
  assert.match(lines[0]!, /summarize: wants claude-haiku-5\.5, resolved to haiku-id, probed 2 min ago\. claude-haiku-5\.5 is not available, so claude-haiku-4\.5 is used \(2 requests today\)/);
  assert.match(lines[1]!, /light: wants claude-haiku-5\.5, not probed yet/);
  assert.match(lines[2]!, /\(5 requests today\)/);
});

test('usage rows count today\'s requests per role; a declined or failed attempt is not a request', () => {
  const log = new UsageLog(undefined, () => 1_000);
  log.record({ at: 1_000, role: 'summarize', wanted: 'a', outcome: 'ok' });
  log.record({ at: 1_000, role: 'summarize', wanted: 'a', outcome: 'fell-back' });
  log.record({ at: 1_000, role: 'light', wanted: 'a', outcome: 'failed' });
  log.record({ at: 1_000, role: 'development', wanted: 'a', outcome: 'declined' });
  assert.deepEqual(log.today(), { summarize: 2, light: 0, development: 0, plan: 0 });
  assert.match(log.line(), /summarize 2, light 0, development 0, plan 0 .*count against the Copilot request budget/);
});

test('the person is asked once per missing development model, and asked again after the answer expires', async () => {
  const r = rig([FULL[0]!], { choice: 'stop' });
  const call = () => r.provider.requestCompletion({ prompt: 'p', modelRole: 'development', model: 'claude-sonnet-5.5', modelSource: 'default' });
  for (let i = 0; i < 3; i++) await assert.rejects(call, DevelopmentModelMissingError);
  assert.equal(r.asked.length, 1);
  r.clock.t += PROBE_TTL_MS + 1;
  await assert.rejects(call, DevelopmentModelMissingError);
  assert.equal(r.asked.length, 2);
});

test('(field case): a TRANSIENT failure (a 5xx, a timeout) is tried again, retry.model.attempts in all; a recovered call leaves a report', async () => {
  const r = rig(FULL);
  const send = r.provider as unknown as { deps: RoutingDeps };
  send.deps.sleep = async () => undefined;
  const list = await send.deps.lm.list();
  let calls = 0;
  list[0]!.send = async () => {
    calls++;
    if (calls === 1) throw new Error('Response status code 503: Service Unavailable');
    return 'the answer';
  };
  send.deps.lm.list = async () => list;
  const got = await r.provider.requestCompletion({ prompt: 'p', modelRole: 'summarize', model: 'grok-4.7', modelSource: 'default' });
  assert.equal(got.text, 'the answer');
  assert.equal(calls, 2);
  const rec = r.reports.find((e) => e.kind === 'model_transient');
  assert.deepEqual([rec?.outcome, rec?.attempts, rec?.via], ['recovered', 2, 'retry']);

  const down = rig(FULL);
  const d = down.provider as unknown as { deps: RoutingDeps };
  d.deps.sleep = async () => undefined;
  const l2 = await d.deps.lm.list();
  let n = 0;
  l2[0]!.send = async () => {
    n++;
    throw new Error('Request timed out');
  };
  d.deps.lm.list = async () => l2;
  await assert.rejects(() => down.provider.requestCompletion({ prompt: 'p', modelRole: 'summarize', model: 'grok-4.7', modelSource: 'default' }), /timed out/);
  assert.equal(n, 2);
  const gave = down.reports.find((e) => e.kind === 'model_transient');
  assert.deepEqual([gave?.outcome, gave?.attempts, gave?.via], ['gave-up', 2, 'retry']);
});

test('Stop on one run\'s row: a model call made for THAT ticket is refused before it is sent; another ticket\'s call goes out', async () => {
  const r = rig(FULL);
  stopItem('ABC-1', 'Stopped by you');
  try {
    await assert.rejects(forTicket('ABC-1', () => r.provider.requestCompletion({ prompt: 'p1', modelRole: 'light', model: 'claude-haiku-4.5', modelSource: 'default' })), /Stopped by you, so nothing was sent to the model/);
    await forTicket('ABC-2', () => r.provider.requestCompletion({ prompt: 'p2', modelRole: 'light', model: 'claude-haiku-4.5', modelSource: 'default' }));
    assert.deepEqual(r.sent.map((s) => s.prompt), ['p2']);
  } finally {
    clearItemStop('ABC-1');
  }
  await forTicket('ABC-1', () => r.provider.requestCompletion({ prompt: 'p3', modelRole: 'light', model: 'claude-haiku-4.5', modelSource: 'default' }));
  assert.deepEqual(r.sent.map((s) => s.prompt), ['p2', 'p3'], 'its next run is not stopped');
});
