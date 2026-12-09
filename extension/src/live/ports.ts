// The production Dev-pipeline ports (the design notes B8), TS side.
//
// Rust never touches the network, so the ticket tracker (Jira via the
// Atlassian MCP server), the coding agent (`gh` + GitHub Copilot Coding
// Agent) and git verification (`gh pr view`) all live here. The Rust
// pipeline (jobs-pipeline `DevPipeline` + `DecisionGate`) stays the single
// authority on step order and the mode allow-list; it reaches these ports
// through sidecar -> extension requests (see handlers.ts). Nothing in this
// folder except the *Vs* / node wiring imports `vscode`, so all of it is
// unit-tested with fakes.

import type { CommandRunner } from '../wizard/ports.js';

export type { CommandRunner };

/** Calls one MCP tool by name. Production: the pinned `uvx mcp-atlassian`
 * server (mcpTools.ts). Tests: a scripted fake. */
export interface McpToolCaller {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

/** Wire shape of a ticket, mirroring `jobs_pipeline::dev::ticket::Ticket`. */
export interface TicketDto {
  id: string;
  title: string;
  description: string;
  repo: string;
  labels: string[];
  /** The Jira issue type (`Bug`, `Story`), when the source read it. A Bug's title is the defect, not the change (commit message, criteria). */
  type?: string;
}

/** Wire shape of the fixed plan, mirroring `jobs_pipeline::dev::plan::Plan`. */
export interface PlanDto {
  milestones: { name: string; breakpoint: string }[];
  planned_files: string[];
}

export interface TicketSourcePort {
  getTicket(ticketKey: string): Promise<TicketDto>;
}

export type AgentPollResult =
  | { status: 'pending' }
  | { status: 'pr_opened'; pr_url: string; branch: string }
  | { status: 'failed'; reason: string };

export interface CodingAgentPort {
  /** `runId` goes into the issue body's D3 provenance marker. */
  assign(ticket: TicketDto, plan: PlanDto, runId: string): Promise<{ handle: string }>;
  poll(handle: string): Promise<AgentPollResult>;
}

/** Facts about a branch on the remote, never the agent's word. */
export interface GitInspectorPort {
  branchExists(repo: string, branch: string): Promise<boolean>;
  commits(repo: string, branch: string): Promise<string[]>;
  diffFiles(repo: string, branch: string): Promise<string[]>;
  diffContent(repo: string, branch: string): Promise<string>;
}

/** Resolves which `owner/name` repository a ticket's work lands in. */
export interface RepoResolver {
  resolveRepo(): Promise<string>;
}

export interface Sleeper {
  sleep(ms: number): Promise<void>;
}

/** Asks whether the kill switch is latched (so a long poll wait can end early). */
export interface StopCheck {
  isStopped(): Promise<boolean>;
}
