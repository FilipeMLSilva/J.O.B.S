// The editor's model routing. Answers the sidecar's `model/request` by role: the sidecar says which role a call is
// (`modelRole`: summarize, light, development, or plan) and which model that role wants (`model`, with `modelSource` saying where
// the name came from); this resolves it against the Copilot models the editor really lists (`vscode.lm.selectChatModels`),
// with a per-role fallback chain, and records what it found with an expiry. `vscode`-free: the editor sits behind `LmPort`
// (routing.vscode.ts), so a fake `vscode.lm` drives the tests.
//

import { adminBudgetBlock, isAdminBudgetBlock } from '../budget/blocked.js';
import { estimateTokens, type CallTokens } from '../budget/creditTable.js';
import { isAutoModel } from '../modelChoice.js';
import { itemStopReason, runKindInScope } from '../control/itemStops.js';
import { ticketInScope } from '../projects/projects.js';
import { retryEmptyOutput, type ModelProvider, type ModelRequestParams, type ModelResponseResult } from '../modelProvider.js';
import {
  DEFAULT_MODELS,
  PROBE_TTL_MS,
  ProbeBook,
  buildProbe,
  chainFor,
  describeProbe,
  isExplicitPin,
  isModelRole,
  matchModel,
  USER_PICK,
  type ModelInfo,
  type ModelRole,
  type ProbeStep,
  type RoleProbe,
} from './roles.js';
import { NO_REPORTS, sanitizeSample, type ResilienceEvent, type ResilienceSink } from '../resilience/report.js';
import { isTransientText, retryTransient } from '../resilience/retry.js';
import { tunable } from '../resilience/tunables.js';
import type { UsageSink } from './usage.js';

export interface LmModelHandle extends ModelInfo {
  send(prompt: string): Promise<string>;
  /** Tokens of a text by this model's tokenizer (`LanguageModelChat.countTokens`). Absent or failing: chars/4. */
  countTokens?(text: string): Promise<number>;
}

/** The slice of `vscode.lm` the routing needs. */
export interface LmPort {
  list(): Promise<LmModelHandle[]>;
  /** The model the person picked or `jobs.chat.model` names: the old behaviour for a call with no role. */
  pick(): Promise<LmModelHandle | undefined>;
}

export interface RoleSettings {
  /** `jobs.models.<role>`; empty or absent means the sidecar's answer (models.json, then the built-in default). */
  wanted(role: ModelRole): string | undefined;
}

export type DevelopmentChoice = 'use-pick' | 'stop';

export interface DevelopmentDecisionPort {
  /** The development model is missing: say so and ask. Resolves `stop` when the person declines or closes the question. */
  askMissing(info: { wanted: string; available: string[] }): Promise<DevelopmentChoice>;
}

export interface RoutingDeps {
  lm: LmPort;
  settings: RoleSettings;
  decide: DevelopmentDecisionPort;
  book: ProbeBook;
  usage?: UsageSink;
  /** The credit budget. `guard` throws at a cap (nothing is sent); `record` adds the call's credits (multiplier x 1 request). */
  credits?: { guard(role?: string): Promise<void>; record(role: string, model: string | undefined, tokens: CallTokens): void };
  log: (message: string) => void;
  /** A one-time notice (a pinned model that is not available). */
  warnOnce?: (key: string, message: string) => void;
  /** Where a fallback, a decision or an unexplained failure is reported. Production: a file under incident-reports/. */
  report?: ResilienceSink;
  now?: () => number;
  /** The wait between two tries of a transient failure (tests pass one that takes no time). */
  sleep?: (ms: number) => Promise<void>;
}

export class ModelUnavailableError extends Error {
  constructor(
    message: string,
    readonly role: ModelRole,
    readonly tried: string[],
  ) {
    super(message);
    this.name = 'ModelUnavailableError';
  }
}

/** The development model is missing and the person did not allow another one. */
export class DevelopmentModelMissingError extends ModelUnavailableError {
  constructor(wanted: string, tried: string[]) {
    super(`The development model ${wanted} is not available in Copilot, and J.O.B.S does not use a different model for development work without being told to. Nothing was sent.`, 'development', tried);
    this.name = 'DevelopmentModelMissingError';
  }
}

/** "claude-sonnet-5.5" as a person reads it: "Sonnet 5.5". */
export function displayModel(id: string): string {
  const words = id.replace(/^claude[-_ ]/i, '').split(/[-_ ]+/).filter(Boolean);
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/** Probe a role against the listed models: the first chain entry that matches wins. */
export function probeRoleAgainst(models: readonly ModelInfo[], role: ModelRole, wanted: string, book: ProbeBook, now: number): RoleProbe {
  const chain = chainFor(role, wanted, models);
  const steps: ProbeStep[] = [];
  for (const m of chain) {
    const hit = matchModel(models, m);
    if (hit) {
      steps.push({ model: m, result: 'found', id: hit.id, ...(hit.name ? { note: hit.name } : {}) });
      book.markFound(m);
      break;
    }
    steps.push({ model: m, result: 'missing', raw: sanitizeSample(`no Copilot model matches "${m}" (vscode.lm lists: ${models.map((x) => x.id).slice(0, 12).join(', ') || 'none'})`) });
    book.markMissing(m);
  }
  const probe = buildProbe(role, wanted, chain, steps, now);
  if (probe.resolved) {
    const hit = models.find((x) => x.id === probe.resolved!.id);
    if (hit?.name) probe.resolved.name = hit.name;
  }
  return probe;
}

export class RoutedLmProvider implements ModelProvider {
  private readonly now: () => number;
  private readonly decisions = new Map<string, { choice: DevelopmentChoice; until: number }>();
  /** The missing models already written up this window session: one report per missing model, not one per role that wanted it. */
  private readonly reportedFallbacks = new Set<string>();

  constructor(private readonly deps: RoutingDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The model list changed, so "you said stop / use my pick" for a missing model no longer describes the world. */
  forgetDecisions(): void {
    this.decisions.clear();
  }

  /** Probe every role now (Health, `@jobs /models`, the first call after the editor starts). Never throws. */
  async probeAll(roles: readonly ModelRole[] = ['summarize', 'light', 'development', 'plan']): Promise<RoleProbe[]> {
    let models: LmModelHandle[] = [];
    try {
      models = (await this.deps.lm.list()).filter((m) => !isAutoModel(m));
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      this.deps.log(`[jobs-models] could not list the Copilot models: ${raw}`);
      this.report({ kind: 'model_fallback', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'probe', sample: raw });
    }
    return roles.map((role) => this.recordProbe(models, role, this.wantedFor(role, undefined)));
  }

  private wantedFor(role: ModelRole, fromSidecar: string | undefined): string {
    return this.deps.settings.wanted(role)?.trim() || fromSidecar?.trim() || DEFAULT_MODELS[role];
  }

  private recordProbe(models: readonly ModelInfo[], role: ModelRole, wanted: string, quiet = false): RoleProbe {
    const before = this.deps.book.last(role);
    const probe = probeRoleAgainst(models, role, wanted, this.deps.book, this.now());
    this.deps.book.set(probe);
    // Each fallback step is logged once per probe, never once per call.
    const changed = !before || before.wanted !== probe.wanted || before.resolved?.id !== probe.resolved?.id || before.status !== probe.status;
    if (changed || before.expiresAt <= this.now()) {
      for (const s of probe.steps) if (s.result === 'missing') this.deps.log(`[jobs-models] ${role}: ${s.model} is not available in Copilot`);
      this.deps.log(`[jobs-models] ${describeProbe(probe)}`);
      if (probe.status === 'fell-back' && probe.resolved) this.announceFallback(role, probe, quiet);
    }
    return probe;
  }

  /** A role runs on an older version of its family: say so once (the notice), log it, and write the report. Never silent. */
  private announceFallback(role: ModelRole, probe: RoleProbe, quiet = false): void {
    const used = probe.resolved!;
    const message = `${displayModel(probe.wanted)} isn't available: using ${displayModel(used.wanted)} for ${role}.`;
    this.deps.log(`[jobs-models] ${message}`);
    if (!quiet) this.deps.warnOnce?.(`fallback:${role}:${probe.wanted.toLowerCase()}:${used.id}`, `J.O.B.S: ${message}`);
    const key = probe.wanted.toLowerCase();
    if (this.reportedFallbacks.has(key)) return;
    this.reportedFallbacks.add(key);
    this.report({ kind: 'model_fallback', outcome: 'fell-back', attempts: 1, subject: probe.wanted, via: 'next-model', stage: role, sample: sanitizeSample(message) });
  }

  async requestCompletion(params: ModelRequestParams): Promise<ModelResponseResult> {
    const role = isModelRole(params.modelRole) ? params.modelRole : undefined;
    // A background caller (the in-depth review) asks the person nothing and
    // shows no notice; what would have been a question (the development model is missing) is a refusal it reports in its own Activity.
    const quiet = params.noQuestions === true;
    await this.deps.credits?.guard(role); // Stage J: at a credit cap nothing is sent
    // A run the person stopped on its own row (control/itemStops.ts) sends nothing more; the others go on.
    const stopped = itemStopReason(ticketInScope(), runKindInScope());
    if (stopped) throw new Error(`${stopped}, so nothing was sent to the model`);
    const sidecarModel = typeof params.model === 'string' && params.model.trim() && params.model.trim().toLowerCase() !== USER_PICK ? params.model.trim() : undefined;
    const source = typeof params.modelSource === 'string' ? params.modelSource : undefined;
    const models = (await this.deps.lm.list()).filter((m) => !isAutoModel(m)); // Copilot's "Auto" is a router, never a role's model

    // A call that names no role (the wizard's probe) and no model: the person's own pick, as always.
    if (!role && !sidecarModel) return { text: await this.send(await this.pickOrThrow(), params.prompt) };

    // A model the user wrote down on purpose: ask for it as written; if it is not there, the user's own pick, and say so once.
    if (isExplicitPin(source) && sidecarModel) {
      const pinned = matchModel(models, sidecarModel);
      if (pinned) return this.answer(role ?? 'development', sidecarModel, this.handle(models, pinned), params.prompt, 'ok');
      const pinRole: ModelRole = role ?? 'development';
      const raw = `no Copilot model matches "${sidecarModel}" (vscode.lm lists: ${models.map((m) => m.id).slice(0, 12).join(', ') || 'none'})`;
      this.deps.log(`[jobs-models] ${pinRole}: pinned model ${sidecarModel} is not available${pinRole === 'development' ? '' : "; using the picker's model"}`);
      if (pinRole === 'development') return this.answerDevelopmentMissing(sidecarModel, [sidecarModel], models.map((m) => m.id), raw, params.prompt, quiet);
      if (!quiet) this.deps.warnOnce?.(sidecarModel, `J.O.B.S: the model "${sidecarModel}" named in your exposed models.json or repos.json is not available in Copilot, so your own pick is used instead.`);
      this.report({ kind: 'model_fallback', outcome: 'fell-back', attempts: 1, subject: sidecarModel, via: 'picker-model', stage: pinRole, sample: raw });
      return this.answer(pinRole, sidecarModel, await this.pickOrThrow(), params.prompt, 'fell-back');
    }

    const r: ModelRole = role ?? 'development';
    const wantedByUser = this.deps.settings.wanted(r);
    // `jobs.models.<role>` set to user-pick, or the sidecar says so (a role set to user-pick): the picker decides.
    if (wantedByUser?.toLowerCase() === USER_PICK) return this.answer(r, USER_PICK, await this.pickOrThrow(), params.prompt, 'ok');
    const wanted = this.wantedFor(r, sidecarModel);
    let probe = this.deps.book.get(r);
    if (!probe || probe.wanted !== wanted) probe = this.recordProbe(models, r, wanted, quiet);
    let found = probe.resolved ? models.find((m) => m.id === probe!.resolved!.id) : undefined;
    if (probe.resolved && !found) {
      // The model went away since the probe: look again now rather than trust an old answer.
      probe = this.recordProbe(models, r, wanted, quiet);
      found = probe.resolved ? models.find((m) => m.id === probe!.resolved!.id) : undefined;
    }
    if (found) return this.answer(r, wanted, this.handle(models, found), params.prompt, probe.status === 'ok' ? 'ok' : 'fell-back');

    const tried = probe.chain;
    const raw = `no Copilot model matches ${tried.map((t) => `"${t}"`).join(', ')} (vscode.lm lists: ${models.map((m) => m.id).slice(0, 12).join(', ') || 'none'})`;
    if (r === 'development') return this.answerDevelopmentMissing(wanted, tried, models.map((m) => m.id), raw, params.prompt, quiet);
    this.report({ kind: 'model_fallback', outcome: 'gave-up', attempts: 1, subject: tried[0] ?? wanted, via: 'none', stage: r, sample: raw });
    this.deps.usage?.record({ at: this.now(), role: r, wanted, outcome: 'failed' });
    throw new ModelUnavailableError(`No ${r} model is available in Copilot (tried ${tried.join(', ')}).`, r, tried);
  }

  /** The development model is missing: ask, never downgrade. `use-pick` is the person's own choice; anything else sends nothing. A report says what happened. */
  private async answerDevelopmentMissing(wanted: string, tried: string[], available: string[], raw: string, prompt: string, quiet = false): Promise<ModelResponseResult> {
    // Quiet: an answer the person already gave stands; with none, nothing is asked and nothing is sent.
    const known = this.decisions.get(wanted.toLowerCase());
    if (quiet && !(known && known.until > this.now())) {
      this.deps.log(`[jobs-models] development: ${wanted} is not available; not asked (a background caller), nothing was sent`);
      this.deps.usage?.record({ at: this.now(), role: 'development', wanted, outcome: 'declined' });
      throw new DevelopmentModelMissingError(wanted, tried);
    }
    const choice = await this.decision(wanted, () => this.deps.decide.askMissing({ wanted, available }));
    this.deps.log(`[jobs-models] development: ${wanted} is not available; the person chose ${choice}`);
    this.report({ kind: 'model_dev_decision', outcome: choice === 'use-pick' ? 'fell-back' : 'gave-up', attempts: 1, subject: wanted, via: 'ask', stage: 'development', sample: raw });
    if (choice === 'use-pick') return this.answer('development', wanted, await this.pickOrThrow(), prompt, 'fell-back');
    this.deps.usage?.record({ at: this.now(), role: 'development', wanted, outcome: 'declined' });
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

  private handle(models: readonly LmModelHandle[], info: ModelInfo): LmModelHandle {
    return models.find((m) => m.id === info.id) as LmModelHandle;
  }

  private async pickOrThrow(): Promise<LmModelHandle> {
    const m = await this.deps.lm.pick();
    if (!m) throw new Error('no Copilot chat model is available (vscode.lm.selectChatModels returned none)');
    return m;
  }

  private async answer(role: ModelRole, wanted: string, model: LmModelHandle, prompt: string, outcome: 'ok' | 'fell-back'): Promise<ModelResponseResult> {
    try {
      const tried = await retryTransient(() => this.send(model, prompt), {
        attempts: tunable('retry.model.attempts'),
        transient: (o) => o.error !== undefined && !isAdminBudgetBlock(o.error) && isTransientText(lmErrorText(o.error)),
        ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
      });
      if (tried.threw) throw tried.error;
      if (tried.recovered) this.report({ kind: 'model_transient', outcome: 'recovered', attempts: tried.attempts, subject: model.id, via: 'retry', stage: role });
      const text = tried.value as string;
      this.deps.usage?.record({ at: this.now(), role, wanted, id: model.id, outcome });
      if (this.deps.credits) this.deps.credits.record(role, model.id, await countCall(model, prompt, text));
      return { text };
    } catch (err) {
      this.deps.usage?.record({ at: this.now(), role, wanted, id: model.id, outcome: 'failed' });
      // What `vscode.lm` itself said (a LanguageModelError carries a code and a message): kept, sanitised, so the real wording of a refusal comes back.
      const retried = !isAdminBudgetBlock(err) && isTransientText(lmErrorText(err)) && tunable('retry.model.attempts') > 1;
      this.report({ kind: 'model_transient', outcome: 'gave-up', attempts: retried ? tunable('retry.model.attempts') : 1, subject: model.id, via: retried ? 'retry' : 'none', stage: role, sample: lmErrorText(err) });
      // An administrator's or organisation's budget block is also a budget event: its own report and a plain message, never a silent failure.
      if (isAdminBudgetBlock(err)) throw adminBudgetBlock(err, role, this.deps.report ?? NO_REPORTS);
      throw err;
    }
  }

  private send(model: LmModelHandle, prompt: string): Promise<string> {
    return retryEmptyOutput(() => model.send(prompt), 'the Copilot chat model');
  }
}

/** The call's tokens: the model's own `countTokens` when it works, else chars/4 (marked estimated). Copilot reports no usage, so these are J.O.B.S's counts. */
export async function countCall(model: { countTokens?(text: string): Promise<number> }, input: string, output: string): Promise<CallTokens> {
  let estimated = false;
  const count = async (text: string): Promise<number> => {
    try {
      const n = await model.countTokens?.(text);
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0) return n;
    } catch {
      // fall through to the estimate
    }
    estimated = true;
    return estimateTokens(text);
  };
  const inputTokens = await count(input);
  const outputTokens = await count(output);
  return { inputTokens, outputTokens, ...(estimated ? { estimated } : {}) };
}

/** The text of an error from `vscode.lm`: `LanguageModelError` has a `code` (`NotFound`, `NoPermissions`, `Blocked`) as well as a message. */
export function lmErrorText(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' && code ? `${code}: ${err.message}` : err.message;
  }
  return String(err);
}

export { PROBE_TTL_MS };
