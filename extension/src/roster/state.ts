// The few things other parts of the extension need from the roster (Home shows the blanket state, Expose lifts the
// blanket and adopts the integrated agents). A tiny module of its own so nobody imports `register.ts` (and `vscode`) for them.

export interface RosterRuntime {
  /** The names of the user's agents mapped in the per-repo dropdown. */
  integrated(): string[];
  /** Take the blanket off (settings back exactly). */
  liftBlanket(): Promise<void>;
  /** Put it back (used when Expose could not finish). */
  reapplyBlanket(): Promise<void>;
  blanketOn(): boolean;
  /** The repo -> agent map as rows, for the Mechanism view. */
  rows(): { repo: string; agent: string; source: 'default' | 'yours' }[];
}

let runtime: RosterRuntime | undefined;

export function setRosterRuntime(r: RosterRuntime | undefined): void {
  runtime = r;
}

export function getRosterRuntime(): RosterRuntime | undefined {
  return runtime;
}

export function blanketOn(): boolean {
  return runtime?.blanketOn() ?? false;
}
