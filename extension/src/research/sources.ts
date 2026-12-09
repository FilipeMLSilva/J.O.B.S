// The one seam between the pipeline's research step and
// the places it reads from (Jira comments, links, sub-tasks and attachments; the ticket archive; the docs
// index). Every block is untrusted data: it is fenced into a prompt, never followed as an instruction.
// No `vscode` import.

export type ResearchSourceId =
  | 'criteria' // R-Pipe (additive): the ticket's acceptance criteria from Stage A's assembly, for the Review profile
  | 'jira-comments'
  | 'jira-links'
  | 'jira-subtasks'
  | 'jira-attachments'
  | 'archive'
  | 'docs'
  // The open pull requests' review comments still waiting on the person (devagent/pipeline/prReviews.ts), for the Dev profile
  | 'pr-reviews'
  // The five places PO research reads (research/po/).
  | 'code-history'
  | 'codebase'
  | 'repo-docs'
  | 'confluence'
  | 'jira-related'
  // read-only Dev research: the ITSM ticket(s) linked to the Jira key, and the AWS resources the ticket names (research/itsmSource.ts, awsSource.ts).
  | 'itsm'
  | 'aws'
  // The GitHub Actions run (or job) the ticket links: its summary and the end of its failed steps' log (research/actionsSource.ts).
  | 'actions';

/** What the safety pass did to a block. A block is never silently altered: each change is named here. */
export type ResearchFlag = 'secret-redacted' | 'injection-suspect' | 'truncated' | 'skipped-binary' | 'skipped-size' | 'jobs-written' | 'superseded';

export interface ResearchBlock {
  source: ResearchSourceId;
  /** Short label shown in the trace and the prompt, e.g. "Comment by A. Person, 2026-10-12" or "ABC-12 (blocks)". */
  title: string;
  /** The text after the safety pass. Empty when the block is only a reference (a skipped attachment). */
  text: string;
  /** Where it came from: a ticket key, an attachment name, a doc path. Never a credential or a host. */
  ref?: string;
  flags: ResearchFlag[];
}

export interface ResearchTicket {
  key: string;
  title: string;
  description: string;
}

export interface ResearchBudget {
  /** Upper bound on the summed `text` length this source may return. */
  maxChars: number;
}

export interface ResearchSource {
  id: string;
  /** A slow source (a CI log read) is waited for this long even when the step's own timeout is shorter; the others are not held for it. */
  minTimeoutMs?: number;
  /** Never throws: a failure returns `[]` and is reported by the source through its own breakage sink. */
  gather(ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]>;
}
