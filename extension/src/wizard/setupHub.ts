// The one place the Setup agent's Verify tool finds the wizard's verifier. The wizard panel registers its own `verify` (the existing
// proof run) while it is open; `jobsSetupVerify` calls it. `vscode`-free.

import type { MemorySettings } from './memoryStep.js';

export interface VerifyItem {
  label: string;
  verdict: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface SetupHub {
  /** The whole Verify run; with a `step`, that one step's check. A string is a message for the agent (a refusal, or what is still to do). */
  verify(step?: string): Promise<VerifyItem[] | string>;
  /** What the scan found, as the guideline section of the agent's read. */
  guideline(): string;
  /** Writes the J.O.B.S global instructions file through the wizard's own plan and approve path. */
  instructions(): Promise<string>;
  /** Saves the mode J.O.B.S opens in, through the Mode step's own write. */
  setMode?(mode: 'dev' | 'po'): Promise<string>;
  /** Records that the person declined a setup step (the guided wizard shows it Skipped). */
  skip?(step: string): Promise<string>;
  /** The guided step list, in order, each with its state. */
  progress?(): string;
  /** Saves the Chat permissions choice (VS Code's `chat.permissions.default`, user scope). */
  setChatPermissions?(choice: 'allowAll' | 'interactive'): Promise<string>;
  /** Turns nested sub-agents on (VS Code's `chat.subagents.allowInvocationsFromSubagents`, user scope). */
  setNestedSubagents?(): Promise<string>;
  /** "Find my budget" with the link of the page where the person sees their budget (the Budget portal step's own path). */
  findBudget?(link: string): Promise<string>;
  /** Saves the Memory & privacy choices through the Memory step's own write, and marks the step done. */
  setMemory?(settings: MemorySettings): Promise<string>;
  /** The Memory & privacy choices now (the saved file's, else the wizard's), and whether they were saved. */
  memory?(): Promise<{ settings: MemorySettings; saved: boolean }>;
}

let hub: SetupHub | undefined;

export function setSetupHub(h: SetupHub | undefined): void {
  hub = h;
}

export function setupHub(): SetupHub | undefined {
  return hub;
}
