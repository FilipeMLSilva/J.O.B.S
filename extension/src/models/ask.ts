// The one sidecar method the role models' small tasks ask through, `models/ask`. The prompt text is defined once, in
// `jobs-expose/prompts/`; this side only names the prompt and supplies the values for its placeholders. The sidecar renders it,
// applies the kill switch, the secret scan, the budget (these requests are NOT free: they count against the Copilot request
// budget) and the context cap, records the trace, and asks the model through `model/request`, which the editor or the headless
// host routes by the prompt's model role (summarize or light). `vscode`-free.

import type { BudgetLimits } from '../budget/ports.js';
import { budgetParams } from '../live/budgetParams.js';
import { contextParams } from '../live/contextParams.js';
import type { AskResult } from '../viewers/modelAsk.js';

export type RolePromptId = 'event-summary' | 'addressed-check' | 'context-summary' | 'topic-tiebreak' | 'merge-comment' | 'acc-deduce' | 'double-check' | 'setup-propose' | 'patch-note' | 'decide-choice' | 'address-plan';

export interface RoleAsk {
  /** `maxValueChars` lowers the sidecar's per-value cap: the summaries send a small context on purpose. */
  ask(prompt: RolePromptId, vars: Record<string, string>, opts?: { maxValueChars?: number }): Promise<AskResult>;
}

interface AskAnswer {
  status: string;
  text?: string;
  message?: string;
}

export function sidecarRoleAsk(
  sidecar: { request<T = unknown>(method: string, params: unknown): Promise<T> },
  opts: { storagePath: string; budget?: () => BudgetLimits; maxContextChars?: () => number | undefined },
): RoleAsk {
  return {
    async ask(prompt, vars, call) {
      const a = await sidecar.request<AskAnswer>('models/ask', {
        storagePath: opts.storagePath,
        prompt,
        vars,
        ...(call?.maxValueChars ? { maxValueChars: call.maxValueChars } : {}),
        ...budgetParams(opts.budget),
        ...contextParams(opts.maxContextChars),
      });
      return a.status === 'answered' && typeof a.text === 'string' ? { ok: true, text: a.text } : { ok: false, status: a.status, message: a.message ?? `The model did not answer (${a.status}).` };
    },
  };
}
