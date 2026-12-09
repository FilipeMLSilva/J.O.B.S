// The door from a Dev run to PO mode. The PO registration (po/actions/register.ts) sets it once its draft service exists; the Dev pipeline
// (devagent/pipeline/session.ts) calls it for its plan's `handovers`. It only makes LOCAL drafts (What and Why as suggestions): nothing is written to Jira.
// No `vscode` import.

export type PoHandover = (source: string, items: readonly { title: string; what: string; why: string }[]) => { id: string; title: string; reused: boolean }[];

let current: PoHandover | undefined;

export function setPoHandover(fn: PoHandover | undefined): void {
  current = fn;
}

/** The handover while PO mode's drafts are available in this window; undefined otherwise. */
export function poHandover(): PoHandover | undefined {
  return current;
}
