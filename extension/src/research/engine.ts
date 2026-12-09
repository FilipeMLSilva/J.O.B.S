// C5 engine (the design notes Stage C): archive search, docs status/verify and
// docs generate. Docs generate is two sidecar calls, deliberately:
//
//  1. `docs/generate` with no confirmation. The sidecar answers
//     `needs_confirmation` with the cost (model requests, characters sent) and
//     a plan id, and makes no model request.
//  2. Only after the user explicitly confirms that cost, `docs/generate` again
//     with `confirmedPlan` set to the quoted plan id. The sidecar checks the id
//     against the files as they are now, so a confirmation never covers
//     anything but what was shown.
//
// There is no code path here that sends `confirmedPlan` without `confirmCost`
// resolving true first (research/engine.test.ts asserts the order).

import { contextParams } from '../live/contextParams.js';
import { formatArchive, formatCost, formatDocsStatus } from './format.js';
import type {
  ArchiveAnswer,
  BudgetLimitsPort,
  DocsStatusAnswer,
  DocsVerifyAnswer,
  GenerateAnswer,
  GenerateCost,
  ResearchDegradedGate,
  ResearchSidecar,
  ResearchUi,
  SourceCut,
} from './ports.js';

export interface ResearchEngineDeps {
  sidecar: ResearchSidecar;
  degraded: () => ResearchDegradedGate | undefined;
  ui: ResearchUi;
  storagePath: string;
  workspaceRoot: () => string | undefined;
  limits: () => BudgetLimitsPort;
  /** `jobs.context.maxChars` (D7), read per call; sent as `maxContextChars` so the sidecar caps the model input. */
  maxContextChars?: () => number | undefined;
}

/** One file's outcome of `generateEach`. */
export interface EachDoc {
  file: string;
  markdown?: string;
  /** Why this file got no document (the model, the budget, an unreadable answer). */
  message?: string;
  /** The model was shown only part of this file (the rest as an outline); its document says "partial source". */
  cut?: Pick<SourceCut, 'shownChars' | 'totalChars'>;
}

export type EachResult =
  | { kind: 'refused'; reason: string }
  | { kind: 'declined' }
  | { kind: 'no_sources' }
  | { kind: 'error'; message: string }
  | { kind: 'done'; modelCalls: number; docs: EachDoc[] };

export type GenerateResult =
  | { kind: 'refused'; reason: string }
  | { kind: 'declined' }
  | { kind: 'no_sources' }
  | { kind: 'generated'; modelCalls: number; /** Only from `generateForFiles`, which shows nothing itself. */ markdown?: string }
  | { kind: 'not_generated'; status: string; message: string }
  | { kind: 'error'; message: string };

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ResearchEngine {
  constructor(private readonly deps: ResearchEngineDeps) {}

  /** `J.O.B.S: Search archive`. Returns the answer, or undefined when nothing was searched. */
  async searchArchive(query?: string): Promise<ArchiveAnswer | undefined> {
    const { sidecar, ui, storagePath } = this.deps;
    const refusal = this.deps.degraded()?.refusalFor(['sidecar']);
    if (refusal) {
      ui.warn(refusal);
      return undefined;
    }
    const asked = query ?? (await ui.askText('J.O.B.S: Search archive', 'Search past tickets, decisions and runs'));
    const text = asked?.trim();
    if (!text) return undefined;
    try {
      const answer = await sidecar.request<ArchiveAnswer>('research/archive', { storagePath, query: text });
      ui.showMarkdown(formatArchive(answer));
      return answer;
    } catch (err) {
      ui.error(`J.O.B.S: the archive search failed. ${message(err)}`);
      return undefined;
    }
  }

  /** `J.O.B.S: Docs status`: the index's own status plus a read-only verify. */
  async docsStatus(): Promise<string | undefined> {
    const { sidecar, ui, storagePath } = this.deps;
    const refusal = this.deps.degraded()?.refusalFor(['sidecar']);
    if (refusal) {
      ui.warn(refusal);
      return undefined;
    }
    const workspaceRoot = this.deps.workspaceRoot();
    if (!workspaceRoot) {
      ui.warn('J.O.B.S: no workspace folder is open, so there are no docs to check.');
      return undefined;
    }
    const params = { storagePath, workspaceRoot };
    let status: DocsStatusAnswer | undefined;
    let verify: DocsVerifyAnswer | undefined;
    const problems: string[] = [];
    try {
      status = await sidecar.request<DocsStatusAnswer>('docs/status', params);
    } catch (err) {
      problems.push(message(err));
    }
    try {
      verify = await sidecar.request<DocsVerifyAnswer>('docs/verify', params);
    } catch (err) {
      problems.push(message(err));
    }
    const text = formatDocsStatus(status, verify) + (problems.length ? `\n(${problems.join('; ')})` : '');
    if (status && verify?.ok !== false) ui.info(text);
    else ui.warn(text);
    return text;
  }

  /**
   * R9: the same gate for the docs of a set of files (the files a pipeline run touched). Quote first (`files` limits the plan; the
   * sidecar still applies its selection rules), ask through `confirm` with the quoted cost, and only on a yes send the plan id back.
   * Shows nothing itself: the caller owns the question and writes the markdown. `no_sources` costs nothing and never asks.
   */
  async generateForFiles(input: { files: string[]; workspaceRoot: string; confirm: (cost: GenerateCost) => Promise<boolean> }): Promise<GenerateResult> {
    const { sidecar, storagePath } = this.deps;
    const refusal = this.deps.degraded()?.refusalFor(['sidecar']);
    if (refusal) return { kind: 'refused', reason: refusal };
    const base = { storagePath, workspaceRoot: input.workspaceRoot, files: input.files, ...this.deps.limits(), ...contextParams(this.deps.maxContextChars) };
    try {
      const quote = await sidecar.request<GenerateAnswer>('docs/generate', base);
      if (quote.status === 'no_sources') return { kind: 'no_sources' };
      if (quote.status !== 'needs_confirmation' || !quote.planId || !quote.cost) {
        return { kind: 'not_generated', status: quote.status, message: quote.message ?? `The sidecar did not quote a cost first (status '${quote.status}'), so nothing was generated.` };
      }
      if (!(await input.confirm(quote.cost))) return { kind: 'declined' };
      const answer = await sidecar.request<GenerateAnswer>('docs/generate', { ...base, confirmedPlan: quote.planId });
      if (answer.status === 'generated' && answer.markdown) return { kind: 'generated', modelCalls: answer.modelCalls ?? 0, markdown: answer.markdown };
      return { kind: 'not_generated', status: answer.status, message: answer.message ?? answer.budget?.reason ?? `Nothing was generated (${answer.status}).` };
    } catch (err) {
      return { kind: 'error', message: message(err) };
    }
  }

  /**
   */
  async generateEach(input: { files: string[]; workspaceRoot: string; confirm: (cost: { files: string[]; modelRequests: number; inputChars: number }) => Promise<boolean> }): Promise<EachResult> {
    const { sidecar, storagePath } = this.deps;
    const refusal = this.deps.degraded()?.refusalFor(['sidecar']);
    if (refusal) return { kind: 'refused', reason: refusal };
    const base = { storagePath, workspaceRoot: input.workspaceRoot, ...this.deps.limits(), ...contextParams(this.deps.maxContextChars) };
    try {
      const quoted: { file: string; planId: string; cost: GenerateCost }[] = [];
      for (const file of input.files) {
        const quote = await sidecar.request<GenerateAnswer>('docs/generate', { ...base, files: [file] });
        if (quote.status === 'no_sources') continue;
        if (quote.status !== 'needs_confirmation' || !quote.planId || !quote.cost) {
          return { kind: 'error', message: quote.message ?? `The sidecar did not quote a cost first for ${file} (status '${quote.status}'), so nothing was generated.` };
        }
        quoted.push({ file, planId: quote.planId, cost: quote.cost });
      }
      if (quoted.length === 0) return { kind: 'no_sources' };
      const yes = await input.confirm({
        files: quoted.map((q) => q.file),
        modelRequests: quoted.reduce((n, q) => n + q.cost.modelRequests, 0),
        inputChars: quoted.reduce((n, q) => n + q.cost.inputChars, 0),
      });
      if (!yes) return { kind: 'declined' };
      const docs: EachDoc[] = [];
      let modelCalls = 0;
      for (const q of quoted) {
        const answer = await sidecar.request<GenerateAnswer>('docs/generate', { ...base, files: [q.file], confirmedPlan: q.planId });
        modelCalls += answer.modelCalls ?? 0;
        const cut = (answer.cost ?? q.cost).cut?.find((c) => c.file === q.file);
        if (answer.status === 'generated' && answer.markdown) docs.push({ file: q.file, markdown: answer.markdown, ...(cut ? { cut: { shownChars: cut.shownChars, totalChars: cut.totalChars } } : {}) });
        else docs.push({ file: q.file, message: answer.message ?? answer.budget?.reason ?? `Nothing was generated (${answer.status}).` });
        // A budget or kill-switch stop ends the run of requests; the files not reached say so.
        if (answer.status === 'budget_stopped' || answer.status === 'refused') {
          for (const rest of quoted.slice(docs.length)) docs.push({ file: rest.file, message: `Not asked: ${answer.status === 'refused' ? 'J.O.B.S is stopped' : 'the model budget stopped this'}.` });
          break;
        }
      }
      return { kind: 'done', modelCalls, docs };
    } catch (err) {
      return { kind: 'error', message: message(err) };
    }
  }

  /** `J.O.B.S: Generate docs`: quote the cost, ask, and only then generate. */
  async generateDocs(): Promise<GenerateResult> {
    const { sidecar, ui, storagePath } = this.deps;
    const refusal = this.deps.degraded()?.refusalFor(['sidecar']);
    if (refusal) return { kind: 'refused', reason: refusal };
    const workspaceRoot = this.deps.workspaceRoot();
    if (!workspaceRoot) {
      const reason = 'no workspace folder is open, so there is nothing to document.';
      ui.warn(`J.O.B.S: ${reason}`);
      return { kind: 'refused', reason };
    }
    const base = { storagePath, workspaceRoot, ...this.deps.limits(), ...contextParams(this.deps.maxContextChars) };
    try {
      const quote = await sidecar.request<GenerateAnswer>('docs/generate', base);
      if (quote.status === 'no_sources') {
        ui.info(quote.message ?? 'No business-logic or UI source files were found to document.');
        return { kind: 'no_sources' };
      }
      if (quote.status !== 'needs_confirmation' || !quote.planId) {
        // The sidecar must always quote first; anything else is refused rather than trusted.
        const text = quote.message ?? `The sidecar did not quote a cost first (status '${quote.status}'), so nothing was generated.`;
        ui.warn(`J.O.B.S: ${text}`);
        return { kind: 'not_generated', status: quote.status, message: text };
      }
      const confirmed = await ui.confirmCost(formatCost(quote.cost));
      if (!confirmed) {
        ui.info('J.O.B.S: nothing was sent to the model.');
        return { kind: 'declined' };
      }
      const answer = await sidecar.request<GenerateAnswer>('docs/generate', { ...base, confirmedPlan: quote.planId });
      return this.finish(answer);
    } catch (err) {
      ui.error(`J.O.B.S: generating docs failed. ${message(err)}`);
      return { kind: 'error', message: message(err) };
    }
  }

  private finish(answer: GenerateAnswer): GenerateResult {
    const { ui } = this.deps;
    if (answer.status === 'generated' && answer.markdown) {
      ui.showMarkdown(answer.markdown);
      const used = answer.cost;
      ui.info(
        used && used.outputChars !== null
          ? `J.O.B.S: docs generated. Used ${answer.modelCalls ?? used.modelRequests} model request(s), ${used.inputChars.toLocaleString('en-US')} characters sent, ${used.outputChars.toLocaleString('en-US')} received.`
          : 'J.O.B.S: docs generated.',
      );
      return { kind: 'generated', modelCalls: answer.modelCalls ?? 0 };
    }
    const reasons: Record<string, string> = {
      needs_confirmation: 'The files changed after the cost was shown, so nothing was sent. Run Generate docs again to see the new cost.',
      refused: 'J.O.B.S is stopped, so nothing was sent.',
      budget_stopped: `The model budget stopped this. ${answer.budget?.reason ?? ''}`.trim(),
      model_unavailable: `The model is not available right now. ${answer.message ?? ''}`.trim(),
      unreadable: `The model's answer could not be used: ${answer.message ?? 'it was not in the expected shape'}. Nothing was written.`,
    };
    const text = reasons[answer.status] ?? answer.message ?? `Nothing was generated (${answer.status}).`;
    ui.warn(`J.O.B.S: ${text}`);
    return { kind: 'not_generated', status: answer.status, message: text };
  }
}
