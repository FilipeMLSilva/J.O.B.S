//
// The report is written by the sidecar (`incident/recovery`, jobs-core/src/recovery.rs), which owns the sanitiser and the
// template. This side sends a CLOSED description: a kind, an outcome, a count, a way out, a short subject (a command word or
// a model id) and, only where the wording is exactly what the maintainers needs, a sample of the raw error text. The sample is cut and
// scrubbed here (`sanitizeSample`) and run through the Rust redactor again before anything reaches disk.
// `vscode`-free; never throws.

/** Every recovery the pipeline can make. Mirrors `RecoveryKind` in jobs-core/src/recovery.rs (a test pins that they match). */
import { tunable } from './tunables.js';
export const RESILIENCE_KINDS = [
  'gh_transient',
  'git_transient',
  'mcp_tool_retry',
  'mcp_restart',
  'mcp_unavailable',
  'model_transient',
  'model_fallback',
  'model_dev_decision',
  'summary_template',
  'prescreen_skipped',
  'sidecar_restart',
  'sidecar_crash_loop',
  'sidecar_request_retry',
  'storage_write_retry',
  'inbox_poll_backoff',
  'viewer_write_retry',
  'hook_timeout',
  'jira_transient',
  'jira_rate_limit',
  'jira_html',
  'jira_access',
  'confluence_transient',
  'confluence_rate_limit',
  'confluence_html',
  'confluence_access',
  'github_transient',
  'github_rate_limit',
  'github_html',
  'github_access',
  'credential_fallback',
] as const;
export type ResilienceKind = (typeof RESILIENCE_KINDS)[number];

/** `recovered`: it worked after a retry or another route. `fell-back`: the mechanical fallback was used. `gave-up`: bounded retries ran out and the error was raised. */
export type ResilienceOutcome = 'recovered' | 'fell-back' | 'gave-up';

/** The way out that was taken. Mirrors `RecoveryVia` in Rust. */
export const RESILIENCE_VIAS = ['retry', 'restart', 'next-model', 'cli-default', 'picker-model', 'template', 'deterministic-order', 'ask', 'stale-cache', 'skip', 'next-source', 'none'] as const;
export type ResilienceVia = (typeof RESILIENCE_VIAS)[number];

export interface ResilienceEvent {
  kind: ResilienceKind;
  outcome: ResilienceOutcome;
  /** Tries made in all (the first one included). */
  attempts?: number;
  /** A short label that carries no company value: a command word (`pr list`), a model id (`claude-sonnet-5.5`). */
  subject?: string;
  via?: ResilienceVia;
  /** The raw error text, when its exact wording matters (a model the CLI refused). Cut and scrubbed by `sanitizeSample`. */
  sample?: string;
  /** The caller's stage word (`summarize`, `push`...), lower-case letters and hyphens. */
  stage?: string;
}

/** Where a recovery is reported. Production: `sidecarSink` (a file under incident-reports/). Tests: an array. */
export interface ResilienceSink {
  report(event: ResilienceEvent): void;
}

export const NO_REPORTS: ResilienceSink = { report: () => undefined };

export const SAMPLE_MAX_CHARS = 300;

/**
 * The raw error text, reduced to something safe to put in a report: one line, at most 300 characters, with addresses, e-mail
 * addresses, long token-shaped strings and file paths replaced by a placeholder. Model ids and plain words stay, because the
 * point of a sample is the CLI's or `vscode.lm`'s exact wording. The Rust side redacts again (it also knows the repo and
 * ticket names); this pass exists so nothing sensitive leaves this process at all.
 */
export function sanitizeSample(text: string, max = tunable('report.sampleMaxChars')): string {
  const clean = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'")]+/gi, '<url>')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>')
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|sk-|AKIA)[A-Za-z0-9_-]{8,}/g, '<token>')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '<token>')
    .replace(/(?:[A-Za-z]:\\|\\\\)[^\s'"]+/g, '<path>')
    .replace(/(?:^|[\s'"(=])(\/(?:Users|home|var|tmp|opt|mnt|srv|etc|root|private)\/[^\s'")]*)/g, (m, p: string) => m.replace(p, '<path>'))
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** A sink with a way to wait for the reports still on their way (a short-lived process flushes before it exits, or the report is lost). */
export interface FlushableSink extends ResilienceSink {
  flush(timeoutMs?: number): Promise<void>;
}

/** A sink that sends each event to the sidecar's `incident/recovery`. A failed send is logged, never raised: reporting must not break the thing it reports on. */
export function sidecarSink(
  sidecar: { request<T = unknown>(method: string, params: unknown): Promise<T> },
  storagePath: string,
  log: (message: string) => void = () => undefined,
  onReport?: (path: string) => void,
): FlushableSink {
  const pending = new Set<Promise<void>>();
  return {
    async flush(timeoutMs = 5000) {
      if (pending.size === 0) return;
      await Promise.race([Promise.allSettled([...pending]).then(() => undefined), new Promise<void>((r) => setTimeout(r, timeoutMs).unref?.())]);
    },
    report(event) {
      const params: Record<string, unknown> = { storagePath, kind: event.kind, outcome: event.outcome };
      if (event.attempts !== undefined) params.attempts = Math.max(0, Math.floor(event.attempts));
      if (event.subject) params.subject = event.subject;
      if (event.via) params.via = event.via;
      if (event.stage) params.stage = event.stage;
      if (event.sample) params.sample = sanitizeSample(event.sample);
      try {
        const sent: Promise<void> = sidecar
          .request<{ incidentReport?: string | null }>('incident/recovery', params)
          .then((r) => {
            if (r?.incidentReport) onReport?.(r.incidentReport);
          })
          .catch((err: unknown) => log(`recovery report (${event.kind}) not written: ${err instanceof Error ? err.message : String(err)}`))
          .finally(() => void pending.delete(sent));
        pending.add(sent);
      } catch (err) {
        log(`recovery report (${event.kind}) not written: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

// The sink the running host installed. Modules deep in the pipeline (the gh runner, the Inbox poll, the viewers' writes) report
// through `resilience` without being handed a sink: the host sets it once, when its sidecar exists. Until then (and in a test
// that sets none) a report goes nowhere, which a test can see by passing its own sink instead.
let installed: ResilienceSink = NO_REPORTS;

export function setResilienceSink(sink: ResilienceSink): void {
  installed = sink;
}

/** The host's sink, read at call time. */
export const resilience: ResilienceSink = {
  report(event) {
    try {
      installed.report(event);
    } catch {
      // reporting never breaks what it reports on
    }
  },
};
