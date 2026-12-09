// The two shapes the roster engine and the blanket still share: a scanned repo, and what the blanket is doing now. Pure and `vscode`-free.
// The old Agents page's view (`deriveRosterView`, its rows and dropdown options) is gone with the page; the Agents screen is wizard/agentsScreen.ts.

export interface ScanRow {
  repo: string;
  exists: boolean;
  signature: string;
  /** The default agent for the stack, `null` when unhandled. */
  agent: string | null;
}

export interface BlanketView {
  on: boolean;
  suppressed: string[];
  noSwitch: string[];
  unsupported: string[];
}
