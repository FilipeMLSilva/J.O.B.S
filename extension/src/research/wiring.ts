// The small adapters between the research step and the sidecar. `vscode`-free so they can be tested; the hosts (the Dev pipeline's
// host.ts, the refine and Review call sites) only pass their own sidecar and trace.

import type { ResearchSidecar } from './ports.js';

/** A failed research source: a closed, sanitised breakage report (no ticket text) and one console line. Never throws. */
export function sidecarResearchReport(sidecar: ResearchSidecar, storagePath: string, trace: (line: string) => void): (what: string) => void {
  return (what) => {
    trace(`[jobs-research] ${what.replace(/\s+/g, ' ').slice(0, 160)}`);
    void sidecar.request('viewers/breakage', { storagePath, action: 'research-source', stage: 'scan' }).catch(() => undefined);
  };
}
