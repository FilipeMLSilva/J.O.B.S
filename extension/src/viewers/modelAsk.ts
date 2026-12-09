// The viewers' model prompts (Re-check, ticket-match ranking, ticket draft) all go through ONE sidecar method,
// `viewers/ask`. The prompt text is defined once, in `jobs-expose/prompts/`, so Expose Mechanism can edit it; this side
// only names the prompt and supplies the values for its placeholders. The sidecar renders it, applies the mode lock, the
// kill switch, the secret scan, the budget and the context cap, records the trace, and asks the model through the
// extension's one model path.

import type { BudgetLimits } from '../budget/ports.js';
import { budgetParams } from '../live/budgetParams.js';
import { contextParams } from '../live/contextParams.js';

export type ViewerPromptId = 'recheck' | 'ticket-match' | 'ticket-draft' | 'docs-update';

/** A value the sidecar cut to fit (the rest sent as an outline), by placeholder. */
export interface ValueCut {
  var: string;
  shownChars: number;
  totalChars: number;
}

export type AskResult = { ok: true; text: string; cut?: ValueCut[] } | { ok: false; status: string; message: string };

export interface ModelAsk {
  ask(prompt: ViewerPromptId, vars: Record<string, string>): Promise<AskResult>;
}

interface AskAnswer {
  status: string;
  text?: string;
  message?: string;
  cut?: ValueCut[];
}

export function sidecarModelAsk(
  sidecar: { request<T = unknown>(method: string, params: unknown): Promise<T> },
  opts: { storagePath: string; budget?: () => BudgetLimits; maxContextChars?: () => number | undefined },
): ModelAsk {
  return {
    async ask(prompt, vars) {
      const a = await sidecar.request<AskAnswer>('viewers/ask', { storagePath: opts.storagePath, prompt, vars, ...budgetParams(opts.budget), ...contextParams(opts.maxContextChars) });
      return a.status === 'answered' && typeof a.text === 'string' ? { ok: true, text: a.text, ...(a.cut?.length ? { cut: a.cut } : {}) } : { ok: false, status: a.status, message: a.message ?? `The model did not answer (${a.status}).` };
    },
  };
}

/** The first balanced JSON object in a model's text (a model may wrap it in prose or a fence). */
export function firstJsonObject(text: string): unknown {
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}
