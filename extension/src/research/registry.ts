// THE REGISTRATION SLOT for the Jira source. The extension's activation calls `registerJiraResearchSource(() => jiraContextSource(...))`
// once; every consumer (Dev pipeline, refine, Review dispatch) then gets it through `jiraSlot()` when it builds its source list. The factory is
// called ONCE PER RUN, so it is where a per-run memo of the Jira read belongs.
// No `vscode` import.

import type { ResearchSource } from './sources.js';

let factory: (() => ResearchSource | undefined) | undefined;

export function registerJiraResearchSource(next: (() => ResearchSource | undefined) | undefined): void {
  factory = next;
}

/** The Jira source for this run, or `undefined` when none is registered or building it failed. Never throws. */
export function jiraSlot(): ResearchSource | undefined {
  try {
    return factory?.();
  } catch {
    return undefined;
  }
}
