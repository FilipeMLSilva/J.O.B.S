// In the headless host: the same role routing as the editor's (extension/src/models/routing.ts), over the Copilot CLI.
// The CLI has no model list, so the CALL is the probe: a call goes out with `--model <wanted>` and, when the CLI says the model
// is not available, the next one in the role's chain is tried; what answered is remembered with an expiry, and a model that
// failed is not asked again for a few minutes. `probeByCalls` is the explicit probe: one text-only line to each candidate with
// `--available-tools=none_such_tool` (J16, added by the transport).
//
// A missing development model asks the same terminal question every other approval asks, and declines with no answer: it is
// never quietly replaced. That holds for a model somebody pinned on purpose (a repo's `model`, a prompt's own entry) as much
// as for the role's own: only a role that is not development may fall to the CLI's default, and a report says so.
//

import { retryEmptyOutput, type ModelProvider, type ModelRequestParams, type ModelResponseResult } from '../../extension/src/modelProvider.js';
import { DevelopmentModelMissingError, ModelUnavailableError, type DevelopmentChoice } from '../../extension/src/models/routing.js';
import {
  DEFAULT_MODELS,
  PROBE_TTL_MS,
  ProbeBook,
  buildProbe,
  chainFor,
  isExplicitPin,
  isModelRole,
  isModelUnavailableError,
  USER_PICK,
  type ModelRole,
  type ProbeStep,
  type RoleProbe,
} from '../../extension/src/models/roles.js';
import type { UsageSink } from '../../extension/src/models/usage.js';
import { retryTransient, isTransientText } from '../../extension/src/resilience/retry.js';
import { tunable } from '../../extension/src/resilience/tunables.js';
import { NO_REPORTS, sanitizeSample, type ResilienceEvent, type ResilienceSink } from '../../extension/src/resilience/report.js';
import type { CheckoutAccess, ModelTransport } from './transport.js';

export interface HeadlessRoutingDeps {
  transport: ModelTransport;
  book: ProbeBook;
  /** `jobs.models.<role>` from the config; empty means the sidecar's answer. */
  wanted: (role: ModelRole) => string | undefined;
  /** `jobs.headless.model`: one model for every call, no chain (the escape hatch that existed before roles). */
  override?: string | undefined;
  /** The development model is missing: ask. Production: the terminal approval question. */
  decide: (info: { wanted: string; tried: string[] }) => Promise<DevelopmentChoice>;
  usage?: UsageSink;
  log: (message: string) => void;
  /** Where a fallback, a decision or an unexplained failure is reported. Production: a file under incident-reports/. */
  report?: ResilienceSink;
  now?: () => number;
}

export class RoutedTransportProvider implements ModelProvider {
  private readonly now: () => number;
  private lastAttempts = 1;
  private readonly decisions = new Map<string, { choice: DevelopmentChoice; until: number }>();

  constructor(private readonly deps: HeadlessRoutingDeps) {
    this.now = deps.now ?? Date.now;
  }

  async requestCompletion(params: ModelRequestParams): Promise<ModelResponseResult> {
    const c = params.checkout as CheckoutAccess | undefined;
    const checkout = c && typeof c.cwd === 'string' && c.cwd !== '' ? { cwd: c.cwd, addDirs: Array.isArray(c.addDirs) ? c.addDirs.filter((d) => typeof d === 'string') : [] } : undefined;
    const call = async (model: string | undefined): Promise<string> => {
      // A transient failure (a 5xx, a timeout, a dropped connection) is repeated a bounded number of times; "model not available" and
      // every other refusal is not (the chain or the decision handles those). A repeat that worked still leaves a report.
      const r = await retryTransient(() => this.deps.transport.complete(params.prompt, { ...(checkout ? { checkout } : {}), ...(model ? { model } : {}) }), {
        attempts: tunable('retry.model.attempts'),
        transient: ({ error }) => error !== undefined && !isModelUnavailableError(errText(error)) && isTransientText(errText(error)),
        succeeded: ({ error }) => error === undefined,
      });
      this.lastAttempts = r.attempts;
      if (r.error !== undefined) throw r.error;
      if (r.recovered) this.report({ kind: 'model_transient', outcome: 'recovered', attempts: r.attempts, ...(model ? { subject: model } : {}), via: 'retry', stage: role ?? 'development' });
      return r.value as string;
    };

    const role = isModelRole(params.modelRole) ? params.modelRole : undefined;
    const sidecarModel = typeof params.model === 'string' && params.model.trim() && params.model.trim().toLowerCase() !== USER_PICK ? params.model.trim() : undefined;
    const source = typeof params.modelSource === 'string' ? params.modelSource : undefined;
    const r: ModelRole = role ?? 'development';

    if (this.deps.override) return { text: await this.record(r, this.deps.override, this.deps.override, () => call(this.deps.override)) };
    if (!role && !sidecarModel) return { text: await call(undefined) };

    // A model written down on purpose: as written. If the CLI refuses it, development ASKS (the same decision the chain path
    // raises); any other role goes to the CLI's own default, and a report says so.
    if (isExplicitPin(source) && sidecarModel) {
      try {
        return { text: await this.record(r, sidecarModel, sidecarModel, () => call(sidecarModel)) };
      } catch (err) {
        const raw = errText(err);
        if (!isModelUnavailableError(raw)) throw err;
        this.deps.book.markMissing(sidecarModel);
        this.deps.log(`[jobs-models] ${r}: pinned model ${sidecarModel} is not available${r === 'development' ? '' : "; using the CLI's default model"}`);
        if (r === 'development') return { text: await this.developmentMissing(r, sidecarModel, [sidecarModel], raw, call) };
        this.report({ kind: 'model_fallback', outcome: 'fell-back', attempts: 1, subject: sidecarModel, via: 'cli-default', stage: r, sample: raw });
        return { text: await this.record(r, sidecarModel, undefined, () => call(undefined), 'fell-back') };
      }
    }

    const userWanted = this.deps.wanted(r)?.trim();
    if (userWanted?.toLowerCase() === USER_PICK) return { text: await call(undefined) };
    const wanted = userWanted || sidecarModel || DEFAULT_MODELS[r];
    const chain = chainFor(r, wanted);
    const steps: ProbeStep[] = [];
    let lastRaw = '';
    for (const [i, candidate] of chain.entries()) {
      if (this.deps.book.isKnownMissing(candidate)) {
        steps.push({ model: candidate, result: 'skipped' });
        continue;
      }
      try {
        const text = await this.record(r, wanted, candidate, () => call(candidate), i === 0 ? 'ok' : 'fell-back');
        this.deps.book.markFound(candidate);
        steps.push({ model: candidate, result: 'found', id: candidate });
        this.finish(r, wanted, chain, steps);
        return { text };
      } catch (err) {
        const raw = errText(err);
        if (!isModelUnavailableError(raw)) throw err;
        this.deps.book.markMissing(candidate);
        steps.push({ model: candidate, result: 'missing', raw: sanitizeSample(raw) });
        lastRaw = raw;
        this.deps.log(`[jobs-models] ${r}: ${candidate} is not available in Copilot${i + 1 < chain.length ? `; trying ${chain[i + 1]}` : ''}`);
        // Development has one candidate and a decision of its own (below); every other role reports each step down its chain.
        const more = i + 1 < chain.length;
        if (r !== 'development') this.report({ kind: 'model_fallback', outcome: more ? 'fell-back' : 'gave-up', attempts: 1, subject: candidate, via: more ? 'next-model' : 'none', stage: r, sample: raw });
      }
    }
    this.finish(r, wanted, chain, steps);
    if (r === 'development') return { text: await this.developmentMissing(r, wanted, chain, lastRaw, call) };
    this.deps.usage?.record({ at: this.now(), role: r, wanted, outcome: 'failed' });
    throw new ModelUnavailableError(`No ${r} model is available in Copilot (tried ${chain.join(', ')}).`, r, chain);
  }

  /**
   * The development model is not available: ask, never downgrade. `use-pick` sends the call to the CLI's own default model (a
   * choice the person made); anything else sends nothing and raises the decision. Either way a report says what happened.
   */
  private async developmentMissing(r: ModelRole, wanted: string, tried: string[], raw: string, call: (model: string | undefined) => Promise<string>): Promise<string> {
    const choice = await this.decision(wanted, () => this.deps.decide({ wanted, tried }));
    this.deps.log(`[jobs-models] development: ${wanted} is not available; the decision was ${choice}`);
    this.report({ kind: 'model_dev_decision', outcome: choice === 'use-pick' ? 'fell-back' : 'gave-up', attempts: 1, subject: wanted, via: 'ask', stage: 'development', ...(raw ? { sample: raw } : {}) });
    if (choice === 'use-pick') return this.record(r, wanted, undefined, () => call(undefined), 'fell-back');
    this.deps.usage?.record({ at: this.now(), role: r, wanted, outcome: 'declined' });
    throw new DevelopmentModelMissingError(wanted, tried);
  }

  private report(event: ResilienceEvent): void {
    try {
      (this.deps.report ?? NO_REPORTS).report(event);
    } catch {
      // reporting never breaks the call it reports on
    }
  }

  /** The person is asked once per missing development model, not once per call: the answer stands for as long as a probe does. */
  private async decision(wanted: string, ask: () => Promise<DevelopmentChoice>): Promise<DevelopmentChoice> {
    const key = wanted.toLowerCase();
    const known = this.decisions.get(key);
    if (known && known.until > this.now()) return known.choice;
    const choice = await ask();
    this.decisions.set(key, { choice, until: this.now() + PROBE_TTL_MS });
    return choice;
  }

  private finish(role: ModelRole, wanted: string, chain: string[], steps: ProbeStep[]): void {
    this.deps.book.set(buildProbe(role, wanted, chain, steps, this.now()));
  }

  private async record(role: ModelRole, wanted: string, id: string | undefined, run: () => Promise<string>, outcome: 'ok' | 'fell-back' = 'ok'): Promise<string> {
    try {
      const text = await run();
      this.deps.usage?.record({ at: this.now(), role, wanted, ...(id ? { id } : {}), outcome });
      return text;
    } catch (err) {
      // A model that is not there never reached a model: it is counted as a failed attempt by the caller's chain, not here.
      if (!isModelUnavailableError(errText(err))) {
        this.deps.usage?.record({ at: this.now(), role, wanted, ...(id ? { id } : {}), outcome: 'failed' });
        // A failure this build does not recognise as "model not available". The raw wording is kept: if the CLI's real
        // "not available" text differs from the guess, this is where it first shows up.
        this.report({ kind: 'model_transient', outcome: 'gave-up', attempts: this.lastAttempts, ...(id ? { subject: id } : {}), via: this.lastAttempts > 1 ? 'retry' : 'none', stage: role, sample: errText(err) });
      }
      throw err;
    }
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The explicit probe: one text-only line to each candidate in the role's chain until one answers. Never throws. */
export async function probeByCalls(transport: ModelTransport, role: ModelRole, wanted: string, book: ProbeBook, now: () => number = Date.now, report?: ResilienceSink): Promise<RoleProbe> {
  const chain = chainFor(role, wanted);
  const steps: ProbeStep[] = [];
  for (const candidate of chain) {
    try {
      const text = await retryEmptyOutput(() => transport.complete('Reply with the single word OK.', { model: candidate }), 'the Copilot CLI', 1);
      if (text.trim()) {
        book.markFound(candidate);
        steps.push({ model: candidate, result: 'found', id: candidate });
        break;
      }
    } catch (err) {
      const unavailable = isModelUnavailableError(errText(err));
      if (unavailable) book.markMissing(candidate);
      steps.push({ model: candidate, result: 'missing', note: unavailable ? 'not available' : errText(err).slice(0, 120), raw: sanitizeSample(errText(err)) });
      try {
        report?.report({ kind: unavailable ? 'model_fallback' : 'model_transient', outcome: unavailable ? 'fell-back' : 'gave-up', attempts: 1, subject: candidate, via: unavailable ? 'next-model' : 'none', stage: role, sample: errText(err) });
      } catch {
        // reporting never breaks the probe
      }
      continue;
    }
    steps.push({ model: candidate, result: 'missing', note: 'answered nothing' });
  }
  const probe = buildProbe(role, wanted, chain, steps, now());
  book.set(probe);
  return probe;
}
