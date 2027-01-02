// The tunables registry, TS side (the design notes, F1). EVERY timeout, retry count and cap the resilience pass touches lives
// in this one list: a key, a default, a range and a doc line. One accessor, `tunable(key)`, reads the value AT CALL TIME:
// nothing is cached at import, so a changed value applies to the next call with no restart.
//
// Agent X (live Expose) will read these from exposed files and install them with `setTunableSource`; the sidecar's twin is
// `jobs-resilience/src/tunables.rs` (`tunables/set` over the bridge). A key that exists on both sides carries the same default
// (a test in jobs-core pins that). `vscode`-free.

import { DEFAULT_RATE_TABLE, DEFAULT_STOP_PCT, DEFAULT_WARN_PCT } from '../budget/creditTable.js';

export interface TunableDef {
  key: string;
  default: number;
  min: number;
  max: number;
  /** One line a person can read: what it bounds and what the unit is. */
  doc: string;
}

function def(key: string, dflt: number, min: number, max: number, doc: string): TunableDef {
  return { key, default: dflt, min, max, doc };
}

/** Default rate of a rate-table row, in cents per 1M tokens. */
function rate(id: string, field: 'input' | 'cachedInput' | 'output'): number {
  return Math.round((DEFAULT_RATE_TABLE.find((r) => r.id === id)?.[field] ?? 0) * 100);
}
function longRate(id: string, field: 'input' | 'cachedInput' | 'output' | 'aboveTokens'): number {
  const t = DEFAULT_RATE_TABLE.find((r) => r.id === id)?.longContext;
  return field === 'aboveTokens' ? (t?.aboveTokens ?? 200_000) : Math.round((t?.[field] ?? 0) * 100);
}

export const TUNABLES = [
  // ---- backoff shared by every retry
  def('retry.baseMs', 500, 10, 60_000, 'First wait before a retry, in ms. It doubles each time up to retry.capMs, with 20% jitter.'),
  def('retry.capMs', 5_000, 100, 120_000, 'The longest single wait between two tries, in ms.'),
  // ---- how many tries (the first included)
  def('retry.gh.attempts', 3, 1, 10, 'Tries in all for a gh call that failed with a transient error (a 5xx, a timeout, a dropped connection).'),
  def('retry.git.attempts', 3, 1, 10, 'Tries in all for a git network call (fetch, pull, push, ls-remote) or a git lock error.'),
  def('retry.mcp.attempts', 2, 1, 6, 'Tries in all for an Atlassian tool call that failed with a transient error. A write is never repeated.'),
  def('retry.mcp.restarts', 1, 0, 5, 'How many times a dead Atlassian connector is started again inside one call.'),
  def('retry.model.attempts', 2, 1, 6, 'Tries in all for a Copilot call that failed with a transient error (a blank answer has retry.model.blankAttempts).'),
  def('retry.model.blankAttempts', 3, 1, 10, 'Tries in all for a Copilot call that came back blank (J13).'),
  def('retry.storage.attempts', 4, 1, 10, 'Tries in all for a write to J.O.B.S storage that was refused for a moment (antivirus, an indexer, two windows).'),
  def('retry.storage.baseMs', 50, 5, 5_000, 'First wait before repeating a refused storage write, in ms; it doubles each time up to 1 s.'),
  def('retry.sidecar.repeats', 1, 0, 3, 'How many times a re-askable request is repeated after the sidecar had to be restarted.'),
  // ---- timeouts
  def('timeout.gh.ms', 120_000, 1_000, 1_800_000, 'How long one gh call may run before it is stopped, in ms.'),
  def('timeout.git.networkMs', 120_000, 1_000, 1_800_000, 'How long a git ls-remote may run before it is stopped, in ms.'),
  def('timeout.git.localMs', 60_000, 1_000, 1_800_000, 'How long a local git command may run before it is stopped, in ms.'),
  def('timeout.git.hookMs', 1_800_000, 5_000, 3_600_000, 'How long a git command that writes the working tree or talks to the remote (worktree add, clone, switch, checkout, merge, commit, push, fetch, pull) may run before it is stopped, in ms. Repo hooks run inside several of them.'),
  def('timeout.model.cliMs', 300_000, 5_000, 3_600_000, 'How long one Copilot CLI call may run before it is stopped, in ms.'),
  def('timeout.sidecar.requestMs', 30_000, 1_000, 600_000, 'How long a short request to the sidecar may wait for an answer before the sidecar is restarted, in ms. Model-backed and long requests have no limit.'),
  def('mcp.downloadMs', 120_000, 1_000, 1_800_000, 'First start of the Atlassian connector (it may download), in ms. jobs.atlassian.downloadTimeoutSeconds overrides it.'),
  def('mcp.initializeMs', 30_000, 1_000, 600_000, 'The connector answering initialize once it has started before, in ms. jobs.atlassian.initializeTimeoutSeconds overrides it.'),
  def('mcp.callMs', 20_000, 1_000, 600_000, 'One Jira or Confluence call, in ms. jobs.atlassian.callTimeoutSeconds overrides it.'),
  // ---- the sidecar's restart guard
  def('sidecar.crashLoop.max', 5, 2, 50, 'Sidecar exits inside the window that count as a crash loop: past this J.O.B.S stops restarting it and says so.'),
  def('sidecar.crashLoop.windowMs', 60_000, 5_000, 3_600_000, 'The window the crash-loop count is taken over, in ms.'),
  // ---- the Inbox
  def('inbox.backoff.baseMs', 60_000, 1_000, 3_600_000, 'First wait after a failed Inbox poll, in ms; it doubles with each failure in a row.'),
  def('inbox.backoff.capMs', 3_600_000, 60_000, 86_400_000, 'The longest wait after repeated Inbox failures, in ms.'),
  def('inbox.retryAfterCapMs', 21_600_000, 60_000, 172_800_000, 'The longest Retry-After from a server that J.O.B.S believes, in ms.'),
  // ---- the viewers' filter
  def('filter.semantic.minRelevancePct', 55, 5, 100, 'The share of a perfect match (in percent) a related item must reach to be listed by the viewers semantic fallback.'),
  // ---- the credit budget (Stage J item 2): Copilot token rates per model family in CENTS per 1M tokens (200 = $2.00), plus the warn and stop shares. UNVERIFIED until the first run at work.
  def('budget.rate.opus.input', rate('opus', 'input'), 0, 1_000_000, 'Copilot rate for Claude Opus input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.opus.cachedInput', rate('opus', 'cachedInput'), 0, 1_000_000, 'Copilot rate for Claude Opus cached input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.opus.output', rate('opus', 'output'), 0, 1_000_000, 'Copilot rate for Claude Opus output tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.sonnet.input', rate('sonnet', 'input'), 0, 1_000_000, 'Copilot rate for Claude Sonnet input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.sonnet.cachedInput', rate('sonnet', 'cachedInput'), 0, 1_000_000, 'Copilot rate for Claude Sonnet cached input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.sonnet.output', rate('sonnet', 'output'), 0, 1_000_000, 'Copilot rate for Claude Sonnet output tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.haiku55.input', rate('haiku55', 'input'), 0, 1_000_000, 'Copilot rate for Claude Haiku 5.5 input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.haiku55.cachedInput', rate('haiku55', 'cachedInput'), 0, 1_000_000, 'Copilot rate for Claude Haiku 5.5 cached input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.haiku55.output', rate('haiku55', 'output'), 0, 1_000_000, 'Copilot rate for Claude Haiku 5.5 output tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.haiku55.long.aboveTokens', longRate('haiku55', 'aboveTokens'), 1_000, 100_000_000, 'Input tokens above which Claude Haiku 5.5 bills at its long-context rates. Unverified until the first run at work.'),
  def('budget.rate.haiku55.long.input', longRate('haiku55', 'input'), 0, 1_000_000, 'Copilot long-context rate for Claude Haiku 5.5 input tokens, in cents per 1M tokens. Unverified until the first run at work.'),
  def('budget.rate.haiku55.long.cachedInput', longRate('haiku55', 'cachedInput'), 0, 1_000_000, 'Copilot long-context rate for Claude Haiku 5.5 cached input tokens, in cents per 1M tokens. Unverified until the first run at work.'),
  def('budget.rate.haiku55.long.output', longRate('haiku55', 'output'), 0, 1_000_000, 'Copilot long-context rate for Claude Haiku 5.5 output tokens, in cents per 1M tokens. Unverified until the first run at work.'),
  def('budget.rate.haiku.input', rate('haiku', 'input'), 0, 1_000_000, 'Copilot rate for Claude Haiku 4.5 input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.haiku.cachedInput', rate('haiku', 'cachedInput'), 0, 1_000_000, 'Copilot rate for Claude Haiku 4.5 cached input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.haiku.output', rate('haiku', 'output'), 0, 1_000_000, 'Copilot rate for Claude Haiku 4.5 output tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.grok.input', rate('grok', 'input'), 0, 1_000_000, 'Copilot rate for Grok input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.grok.cachedInput', rate('grok', 'cachedInput'), 0, 1_000_000, 'Copilot rate for Grok cached input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.grok.output', rate('grok', 'output'), 0, 1_000_000, 'Copilot rate for Grok output tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.grok.long.aboveTokens', longRate('grok', 'aboveTokens'), 1_000, 100_000_000, 'Input tokens above which Grok bills at its long-context rates. Unverified until the first run at work.'),
  def('budget.rate.grok.long.input', longRate('grok', 'input'), 0, 1_000_000, 'Copilot long-context rate for Grok input tokens, in cents per 1M tokens. Unverified until the first run at work.'),
  def('budget.rate.grok.long.cachedInput', longRate('grok', 'cachedInput'), 0, 1_000_000, 'Copilot long-context rate for Grok cached input tokens, in cents per 1M tokens. Unverified until the first run at work.'),
  def('budget.rate.grok.long.output', longRate('grok', 'output'), 0, 1_000_000, 'Copilot long-context rate for Grok output tokens, in cents per 1M tokens. Unverified until the first run at work.'),
  def('budget.rate.other.input', rate('other', 'input'), 0, 1_000_000, 'Copilot rate for any other model input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.other.cachedInput', rate('other', 'cachedInput'), 0, 1_000_000, 'Copilot rate for any other model cached input tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.rate.other.output', rate('other', 'output'), 0, 1_000_000, 'Copilot rate for any other model output tokens, in cents per 1M tokens (200 = $2.00). Unverified until the first run at work.'),
  def('budget.credit.warnPct', DEFAULT_WARN_PCT, 1, 100, 'Share of a credit cap (day, month or run), in percent, at which J.O.B.S warns. Unverified until the first run at work.'),
  def('budget.credit.stopPct', DEFAULT_STOP_PCT, 1, 200, 'Share of a credit cap, in percent, at which J.O.B.S stops sending (the runaway guard and kill switch apply). Unverified until the first run at work.'),
  def('jira.massActionGapSeconds', 10, 1, 120, 'Seconds between two Jira actions of a mass action (Assign to me (N), Start (N), Pending changes Apply): the tickets wait as Queued, so Jira never rate-limits.'),
  def('pace.jira.atOnce', 4, 1, 16, 'Requests to one Jira under way at the same time, all of J.O.B.S together. After a limit it is halved for a while.'),
  def('pace.jira.perMinute', 120, 5, 6_000, 'The most requests to one Jira in a minute. Work in the background uses at most 70% of it.'),
  def('pace.github.atOnce', 4, 1, 32, 'Requests to one GitHub under way at the same time, all of J.O.B.S together. After a limit it is halved for a while.'),
  def('pace.github.perMinute', 180, 5, 6_000, 'The most requests to one GitHub in a minute. Work in the background uses at most 70% of it.'),
  def('pace.ai.atOnce', 3, 1, 12, 'Model calls under way at the same time, all of J.O.B.S together. After a limit it is halved for a while.'),
  def('pace.ai.perMinute', 30, 1, 600, 'The most model calls in a minute. Work in the background uses at most 70% of it.'),
  def('budget.credit.runIdleMinutes', 10, 1, 1_440, 'Minutes of quiet that end a run for the per-run credit cap (model requests carry no run id, so a run is the calls since the last gap this long).'),
  // ---- Stage J: the master @jobs chat, handoffs and compaction
  def('context.nearCapPct', 80, 30, 99, 'Chat size, in percent of the token cap (min of the model input limit and jobs.context.maxTokens), at which a compaction is proposed.'),
  def('context.idleMinutes', 120, 5, 10_080, 'Minutes away after which coming back is an idle return (a compaction boundary; the chat resumes cold, nothing is forced first).'),
  def('context.summaryMaxChars', 2_400, 400, 12_000, 'The longest rolling summary kept in front of a chat, in characters.'),
  def('context.turnLogMax', 60, 10, 400, 'Recent chat turns kept on disk for the compaction summary.'),
  def('context.turnLogChars', 1_500, 200, 12_000, 'Characters kept of each logged turn.'),
  def('context.decisionsMax', 30, 5, 200, 'Decisions kept in the chat decisions log (the template always shows the last 3 with reasons).'),
  def('context.compact.autoAfterAccepts', 3, 2, 20, 'A compaction trigger the person accepted this many times in a row (no decline or undo since) is compacted without asking, with a note and an Undo.'),
  def('context.scope.extensiveTurns', 40, 5, 400, 'A chat that has grown past this many of its own turns is asked once whether the work has become a new topic (the scope guard).'),
  def('context.topic.minPromptChars', 12, 0, 500, 'Prompts shorter than this never count as a topic shift on phrases alone.'),
  def('handoff.freshMinutes', 120, 5, 10_080, 'A handoff for the same role and ticket newer than this is resumed, not started cold.'),
  def('handoff.reportMaxChars', 900, 200, 6_000, 'The longest handoff report entry that goes into the chat that handed the work over, in characters. The full transcript stays on disk.'),
  def('handoff.briefMaxChars', 4_000, 500, 24_000, 'The longest handoff brief sent to a role agent, in characters.'),
  def('handoff.chatTranscriptChars', 3_000, 0, 24_000, 'How much of a handoff transcript (its newest part) a dedicated handoff chat loads, in characters. The chat history is never the data store: J.O.B.S reloads the handoff from its own store.'),
  def('handoff.chatConclusionChars', 160, 40, 600, 'The longest one-line conclusion a dedicated handoff chat sends back to the chat that handed it over, in characters.'),
  def('dispatch.claimMs', 60_000, 5_000, 600_000, 'How long J.O.B.S waits, after a dispatch sent a job into its chat, for the chat agent to start it before it starts the job itself in the background (Copilot signed out, or no model), in milliseconds.'),
  def('dispatch.followMs', 180_000, 30_000, 3_600_000, "2026-10-23: the longest one pipeline tool call in a ticket's chat waits for the run's next question or its end before it says the run is still working (the chat then calls it again to keep following; the run itself is never stopped by this), in ms. 2.5.5 (ABC-2061: \"it staled countless times\"): 3 min, was 15: a long step (the test suites) showed as one silent call."),
  def('review.siblingSearchMs', 8_000, 500, 60_000, "How long a review chat's context waits for the search of the ticket's other pull requests (every signed-in host) before it goes on with the PR listing alone, in milliseconds."),
  def('handoff.entriesMax', 40, 5, 400, 'Handoff entries kept in the chat state (older ones keep only their link).'),
  // ---- Stage W / R9: the worktree install and the docs step (devagent/pipeline/install.ts, docsStep.ts)
  def('timeout.checks.ms', 600_000, 10_000, 86_400_000, "How long one check or test command (lint, a test suite, a suite's build, a testing-agent probe) may run before it is stopped, in ms. A suite in jobs.checks.repos may set its own `timeoutSeconds`."),
  def('install.timeoutMs', 600_000, 10_000, 3_600_000, "How long the repo's install command may run in a new worktree before it is stopped, in ms."),
  def('tests.baseline', 1, 0, 1, '1: a failing unit or integration suite is run once more at the merge-base with the default branch (cached per base commit), and only the failing tests the base does not have count against the change; 0: every failure counts.'),
  def('tests.parallelSuites', 1, 0, 1, '1: in the Tests step, the E2E suites and the other suites of a repository run side by side (each group in order); 0: one after the other (a machine too small for both at once).'),
  def('docs.maxFiles', 10, 1, 40, 'The most touched files one run quotes and documents at the end (one model request each). The files over the cap are left for the next run.'),
  // ---- Stage R: the research step (research/gather.ts, research/profiles.ts)
  def('research.timeoutMs', 8_000, 500, 120_000, 'How long the research step waits for ALL its sources together before going on without the ones still running, in ms.'),
  def('research.dev.totalMaxChars', 12_000, 0, 100_000, 'The most research text, in characters, that goes into the Dev pipeline prompts (refine and writer).'),
  def('research.refine.totalMaxChars', 6_000, 0, 100_000, 'The most research text, in characters, that goes into the backlog refine prompt.'),
  def('research.review.totalMaxChars', 8_000, 0, 100_000, 'The most research text, in characters, that goes into the Review agent handoff.'),
  def('research.perSourceMaxChars', 6_000, 100, 100_000, 'The most text one research source may return, in characters.'),
  def('research.archive.minTermPct', 50, 1, 100, 'The share of the searched words (in percent) an archive hit must contain to be used. Under it the archive returns nothing.'),
  def('research.docs.minScore', 3, 1, 100, 'The relevance score (BM25) a docs hit must reach to be used. Under it the docs return nothing.'),
  // ---- C1: the writer's file context (devagent/engine.ts, devagent/pipeline/candidateFiles.ts)
  def('writer.contextFiles', 8, 1, 30, 'The most candidate files (named in the ticket or ranked by its words, plus the open editor file) whose contents go to the writer in its first request.'),
  def('writer.contextFileChars', 40_000, 1_000, 400_000, 'The most characters kept of ONE candidate file in the writer prompt.'),
  def('writer.contextTotalChars', 120_000, 5_000, 1_000_000, 'The most characters of candidate files, all together, in the writer prompt.'),
  def('writer.promptChars', 200_000, 20_000, 2_000_000, 'The least model-input cap a code writer request gets (jobs.context.maxChars applies when larger; 0 there means no cap).'),
  // ---- reports
  def('report.sampleMaxChars', 300, 50, 2_000, 'Characters of the raw error text a recovery report keeps (it is scrubbed first).'),
] as const satisfies readonly TunableDef[];

export type TunableKey = (typeof TUNABLES)[number]['key'];

/** Where live values come from. Agent X installs one that reads the exposed folder; `undefined` for a key means "use the default". */
export type TunableSource = (key: string) => number | undefined;

let source: TunableSource | undefined;

export function setTunableSource(next: TunableSource | undefined): void {
  source = next;
}

const BY_KEY = new Map<string, TunableDef>(TUNABLES.map((t) => [t.key, t]));

export function tunableDef(key: string): TunableDef | undefined {
  return BY_KEY.get(key);
}

/**
 * The value of `key` NOW: the installed source's value if it gives a finite number, clamped to the key's range, else the
 * default. Read at call time, never cached.
 */
export function tunable(key: TunableKey): number {
  const d = BY_KEY.get(key) as TunableDef;
  let v: number | undefined;
  try {
    v = source?.(key);
  } catch {
    v = undefined; // a broken source never breaks the call that reads a value
  }
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(d.max, Math.max(d.min, Math.round(v))) : d.default;
}

/** Every key with the value in force: Mechanism view, `@jobs /tunables`, tests. */
export function describeTunables(): { key: string; value: number; default: number; min: number; max: number; doc: string; overridden: boolean }[] {
  return TUNABLES.map((t) => ({ key: t.key, value: tunable(t.key), default: t.default, min: t.min, max: t.max, doc: t.doc, overridden: tunable(t.key) !== t.default }));
}
