import type { AdoptedAtlassian } from '../roster/atlassian.js';
// Shared, `vscode`-free types for the wizard (the design notes, A5). Every
// step's pure logic speaks these types so the step engine, the tests and
// the (thin) webview wiring all agree on one shape.

/** The wizard's step sequence, in the order the design notes's A5 row lists
 * them plus the Mode gate (P2) folded in between the connections and Memory,
 * per this milestone's brief. Jira and Confluence are two steps (each
 * proved by J.O.B.S's own REST client, no connector), and the developer
 * portal budget has its own optional step after ITSM, and AWS (the AWS CLI,
 * read only) its own optional step after the budget. */
export const STEP_IDS = [
  'scan',
  'copilot',
  'setup',
  'globalInstructions',
  'github',
  'jira',
  'confluence',
  'itsm',
  'budget',
  'aws',
  'mode',
  'memory',
  'verify',
] as const;

export type StepId = (typeof STEP_IDS)[number];

/** Step ids that no longer exist, for anything that may still name one (a saved position, an old link): the one step was "atlassian". */
const RETIRED_STEP_IDS: Readonly<Record<string, StepId>> = { atlassian: 'jira' };

/** A step id as given (current or retired), as a current one; undefined when it names no step. */
export function stepIdOf(id: string): StepId | undefined {
  if ((STEP_IDS as readonly string[]).includes(id)) return id as StepId;
  return Object.hasOwn(RETIRED_STEP_IDS, id) ? RETIRED_STEP_IDS[id] : undefined;
}

export type ExecMode = 'dev' | 'po';

/** Result of a single external command run to completion (never a
 * long-lived process — see McpLauncher for that). */
export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The outcome of one proof (a real check that something works), used by
 * both a step's own "Proof:" line and by the Verify step's re-run of every
 * proof. `stepId` lets Verify point a failure back at the step that owns it
 * (the design notes A5 breakpoint: "a clear couldn't-confirm with the
 * reason"; M2 breakpoint: a bad token "point[s] to the Jira step"). */
export interface ProofResult {
  stepId: StepId;
  proofId: string;
  label: string;
  ok: boolean;
  detail: string;
}

/** One row in a scan/adopt report (the wizard's first step). */
export interface ScanFinding {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  /** True when this finding means something already on the machine was
   * adopted rather than left for the user to configure from scratch. */
  adopted: boolean;
  /** The settings of the person's own Atlassian MCP server, adopted into the wizard (never its token). */
  atlassian?: AdoptedAtlassian;
}

export interface DiffResult {
  /** True when there is nothing to write — proposed already matches final. */
  unchanged: boolean;
  /** Unified-style +/- lines, empty when unchanged. */
  lines: string[];
  /** The content that would be written if approved. */
  finalContent: string;
}
