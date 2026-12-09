// One sanitised the maintainers report per EPISODE of trouble with Jira, Confluence or GitHub, not one per call (rule: every failure/fallback is reported,
// see resilience/report.ts). An episode is "the service has been in this kind of trouble since it last answered cleanly": the first
// call that hits it files the report, the calls that fail the same way after it file nothing, and a clean 2xx answer ends the episode
// so the next one is reported again. The report carries a closed kind, an outcome, a count and a short status word (`HTTP 502`,
// `ECONNRESET`): no token, no host name, no ticket text. vscode-free; never throws.

import { resilience, type ResilienceEvent, type ResilienceKind, type ResilienceSink } from '../resilience/report.js';

export type EpisodeService = 'jira' | 'github' | 'confluence';
export type EpisodeTopic = 'transient' | 'rate_limit' | 'html' | 'access';

/** What the shared HTTP layer says about one `request()`: it retried, waited on a rate limit, or gave up. */
export interface HttpEpisode {
  topic: 'transient' | 'rate_limit';
  outcome: 'recovered' | 'gave-up';
  /** Tries made in all (the first included). */
  attempts: number;
  /** A status or error-code word: `HTTP 502`, `ECONNRESET`, `HTTP 429`. Never a message. */
  sample: string;
  /** A stage word (lower-case letters and hyphens). */
  stage?: string;
}

export class EpisodeReporter {
  private readonly open = new Set<string>();

  /** `sink` is read at call time by default, so the host's sink installed later is used. */
  constructor(
    private readonly service: EpisodeService,
    private readonly sink: ResilienceSink = resilience,
  ) {}

  /** Files the report unless this topic's episode is already open. Returns true when a report was filed. */
  file(topic: EpisodeTopic, event: Omit<ResilienceEvent, 'kind'>): boolean {
    if (this.open.has(topic)) return false;
    this.open.add(topic);
    try {
      this.sink.report({ kind: `${this.service}_${topic}` as ResilienceKind, ...event });
    } catch {
      // reporting never breaks what it reports on
    }
    return true;
  }

  fromHttp(e: HttpEpisode): void {
    this.file(e.topic, { outcome: e.outcome, attempts: e.attempts, via: e.outcome === 'recovered' ? 'retry' : 'none', sample: e.sample, ...(e.stage ? { stage: e.stage } : {}) });
  }

  /** A clean answer came back: every open episode of this service is over. */
  settle(): void {
    this.open.clear();
  }
}
