// B4 (spec jobs-2.4-action-contract.md section 3): the action contract types. `vscode`-free, data and types only.
// An agent in a slot is INSTRUCTIONS, not capabilities: J.O.B.S supplies the tools, from the contract's capabilities (catalogue.ts + resolver.ts).

/** The slots (spec section 3). */
export const SLOT_IDS = [
  'orchestrator', 'planning', 'research', 'development', 'tests', 'checker', 'review', 'refinement', 'docs', 'pr', 'address', 'fix-checks', 'touchup', 'po-research', 'po-propose', 'editor',
  'validation',
  // The Testing agent: proves the criteria on this machine (suites, a sandbox, read-only probes). Agent and model, like Development.
  'testing',
] as const;
export type SlotId = (typeof SLOT_IDS)[number];

/**
 * The CLOSED list of capabilities. Nothing here grants a raw git push, a `gh` write, a terminal or the network: those do not exist as capabilities, so no
 * contract can name them and no tool can be given for them.
 */
export const CAPABILITIES = [
  // the spec's
  'read.worktree', 'search.worktree', 'callgraph', 'read.ticket', 'read.research', 'run.checks', 'edit.worktree', 'submit',
  // J.O.B.S's own domain tools
  'jira.read', 'jira.write', 'aws.read', 'aws.write', 'itsm.read', 'itsm.write', 'github.read', 'docs.write', 'repo.provision', 'repo.workflow', 'db.migration',
  // B5a (B4 ruling): Confluence is its own system with its own `allowWrite`, not a flavour of Jira
  'confluence.read', 'confluence.write',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export function isCapability(v: unknown): v is Capability {
  return typeof v === 'string' && (CAPABILITIES as readonly string[]).includes(v);
}

/** Capabilities that change something outside the model's answer. A SESSION contract may hold none of them in 2.5.0 (runner/session.ts refuses it). */
export const WRITE_CAPABILITIES: readonly Capability[] = ['edit.worktree', 'jira.write', 'aws.write', 'itsm.write', 'docs.write', 'repo.provision', 'repo.workflow', 'db.migration', 'confluence.write'];

export type ModelRole = 'plan' | 'development' | 'review' | 'cheap';

/** A parsed-and-validated answer, or the reason it was refused. Never a partial value. */
export type SchemaResult<O> = { ok: true; value: O } | { ok: false; error: string };

export interface Schema<O> {
  /** What the model said, as text. Returns the validated value or why not. */
  parse(text: string): SchemaResult<O>;
  /** The JSON Schema form, for `jobs_submit`'s input (a session finishes by calling it). */
  json?: Record<string, unknown>;
  /** A session submits an OBJECT (the tool's input), not text: validates it. Defaults to `parse(JSON.stringify(v))`. */
  validate?(v: unknown): SchemaResult<O>;
}

/** What `verify()` returns. `check` is a hardline rule id (Enforce refuses, Warn is amber and counted) or a floor id (always refuses). */
export interface Finding {
  check: string;
  text: string;
}

export interface RunCtx {
  runId: string;
  ticket?: string;
  repo?: string;
}

export interface Limits {
  maxTurns: number;
  maxToolCalls: number;
  maxTokens: number;
  wallMs: number;
}

export type GateId = string;
export type WriteOp = string;
export type FixtureSetId = string;

export interface ActionContract<I = unknown, O = unknown, H = unknown> {
  id: SlotId;
  version: number;
  kind: 'call' | 'session';
  /** THE one input builder; the judge of this action uses the same one. */
  inputs: (input: I) => string;
  /** Session only. Closed list; never a write to git, Jira or GitHub in 2.5.0. */
  capabilities: Capability[];
  output: Schema<O>;
  verify(o: O, ctx: RunCtx): Finding[] | Promise<Finding[]>;
  gates: GateId[];
  writes: WriteOp[];
  handover?: Schema<H>;
  limits: Limits;
  recommendedModel: ModelRole;
  fixtures?: FixtureSetId;
}
