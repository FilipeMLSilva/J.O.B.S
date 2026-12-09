// The Stage J prompts are files in jobs-expose/prompts/ (summary, survival template, handoff brief, handoff report, topic
// tie-break), exported through Expose like every prompt. This reads the active template of one prompt from the sidecar: the exposed
// override when valid, else the built-in. `undefined` when the sidecar cannot be asked; the caller then uses its built-in copy and
// reports the fallback. `vscode`-free.

import { resilience } from '../resilience/report.js';

export interface PromptSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export async function fetchPromptTemplate(sidecar: PromptSidecar, id: string): Promise<string | undefined> {
  try {
    const r = await sidecar.request<{ template?: string }>('expose/prompt', { id });
    return typeof r.template === 'string' && r.template.trim() ? r.template : undefined;
  } catch (err) {
    resilience.report({ kind: 'summary_template', outcome: 'fell-back', attempts: 1, via: 'template', stage: 'context-prompt', subject: id, sample: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}
