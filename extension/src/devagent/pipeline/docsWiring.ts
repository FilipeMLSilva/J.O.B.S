// R9: the docs step's production wiring, shared by the editor host (host.ts) and the headless host: the research engine's
// quote-ask-generate gate (`generateEach`) behind the `DocsClosing` port, and the incremental re-index afterwards.
// The engine's own UI is never used here (the pipeline asks through its approval port), so every method is a no-op. No `vscode` import.

import type { BudgetLimits } from '../../budget/ports.js';
import { ResearchEngine } from '../../research/engine.js';
import type { ResearchSidecar, ResearchUi } from '../../research/ports.js';
import { sidecarModelAsk } from '../../viewers/modelAsk.js';
import { JOBS_HEADER_RE } from './docsLayout.js';
import type { DocsClosing } from './docsStep.js';

/** The heading of the section J.O.B.S writes from the code (jobs-docs `structure::STRUCTURE_HEADING`). */
export const STRUCTURE_HEADING = '## Structure (read from the code)';

const SILENT_UI: ResearchUi = {
  askText: async () => undefined,
  confirmCost: async () => false,
  showMarkdown: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const DEFAULT_LIMITS: BudgetLimits = { maxModelRequestsPerRun: 25, maxModelRequestsPerDay: 300 };

export function buildDocsClosing(deps: {
  sidecar: ResearchSidecar;
  storagePath: string;
  budget?: () => BudgetLimits;
  maxContextChars?: () => number | undefined;
}): DocsClosing {
  const engine = new ResearchEngine({
    sidecar: deps.sidecar,
    degraded: () => undefined,
    ui: SILENT_UI,
    storagePath: deps.storagePath,
    workspaceRoot: () => undefined,
    limits: () => deps.budget?.() ?? DEFAULT_LIMITS,
    ...(deps.maxContextChars ? { maxContextChars: deps.maxContextChars } : {}),
  });
  // A document the repository already had is brought up to date in its own structure (the `docs-update` prompt, its budget and secret checks).
  const ask = sidecarModelAsk(deps.sidecar, { storagePath: deps.storagePath, ...(deps.budget ? { budget: deps.budget } : {}), ...(deps.maxContextChars ? { maxContextChars: deps.maxContextChars } : {}) });
  return {
    generateEach: (input) => engine.generateEach(input),
    update: async ({ file, source, doc }) => {
      // The file's structure, read from the code by the sidecar (what each type extends, implements or mixes in), follows the source,
      // so the model states relations as the code has them; a J.O.B.S document's "Structure (read from the code)" section is written again
      // from the code after the model's answer, never left to it. A sidecar without `docs/structure` changes nothing.
      const structure = await deps.sidecar.request<{ prompt?: string }>('docs/structure', { path: file, text: source }).catch(() => undefined);
      const block = structure?.prompt ? `\n\n${structure.prompt}` : '';
      const a = await ask.ask('docs-update', { SOURCE_BLOCK: `path: ${file}\n\n${source}${block}`, DOC_BLOCK: doc });
      if (!a.ok) return { ok: false, message: a.message };
      let markdown = a.text;
      if (structure && (JOBS_HEADER_RE.test(doc) || doc.includes(STRUCTURE_HEADING))) {
        const fresh = await deps.sidecar.request<{ document?: string }>('docs/structure', { path: file, text: source, document: markdown }).catch(() => undefined);
        if (fresh?.document) markdown = fresh.document;
      }
      // A source too long for one model input is cut out loud by the sidecar (a note and an outline of the rest).
      const cut = a.cut?.find((c) => c.var === 'SOURCE_BLOCK');
      return { ok: true, markdown, ...(cut ? { cut: { shownChars: cut.shownChars, totalChars: cut.totalChars } } : {}) };
    },
    reindex: async (root) => {
      await deps.sidecar.request('docs/reindexIncremental', { storagePath: deps.storagePath, workspaceRoot: root });
    },
  };
}
