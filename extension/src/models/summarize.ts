// plain-language summaries for the Inbox and the notifications, on the summarize model with a SMALL context.
//
// The deterministic template stays the source of truth: the sidecar's `inbox/diff` still writes every event's sentence, and
// this only offers a better one. What keeps it cheap (these requests count against the Copilot budget):
//  - one request per poll batch: all the new events of one poll go in one call;
//  - the context is capped (`jobs.models.summaryMaxChars`, default 4000 characters of event facts; the overflow keeps its template);
//  - a cache keyed by the hash of the event set, so the same events never cost a second request;
//  - no events means no call, and an unchanged poll (a 304) produces no events.
//
// Any failure falls back to the template and says so in the log: a refused or failed request, an empty or unreadable answer
// (J13/J14: an empty answer is retried by the provider, and nothing is ever extracted from nothing), an answer that does not
// pass the schema. The model can raise an event's tone from info to needs_you or good_news; it can never lower one the
// deterministic diff already set, and it decides no approval and no write.

import { resilience } from '../resilience/report.js';
import { createHash } from 'node:crypto';
import type { FeedEvent, Tone } from '../inbox/feedTypes.js';
import { firstJsonObject } from '../viewers/modelAsk.js';
import type { RoleAsk } from './ask.js';

const MAX_SUMMARY_CHARS = 240;
const MAX_NAME_CHARS = 60;
const TITLE_CHARS = 60;
const FACT_CHARS = 160;
const CACHE_MAX = 30;
const URGENCIES: readonly Tone[] = ['needs_you', 'good_news', 'info'];

export interface SummaryItem {
  name: string;
  summary: string;
  urgency: Tone;
}

export interface SummarizerDeps {
  ask: RoleAsk;
  /** `jobs.models.summaryMaxChars`, read per call. 0 turns summaries off. */
  maxChars: () => number;
  log: (message: string) => void;
}

const oneLine = (s: string, max: number): string => s.replace(/\s+/g, ' ').trim().slice(0, max);

/** The facts block: one numbered line per event, cut to the cap. Returns how many events it holds. */
export function buildEventsBlock(events: readonly FeedEvent[], cap: number): { block: string; count: number } {
  const lines: string[] = [];
  let used = 0;
  for (const [i, e] of events.entries()) {
    const line = `[${i + 1}] ${e.type} ${e.item} "${oneLine(e.title, TITLE_CHARS)}" | ${oneLine(e.summary, FACT_CHARS)}`;
    if (used + line.length + 1 > cap && lines.length > 0) break;
    const clipped = line.slice(0, Math.max(40, cap - used));
    lines.push(clipped);
    used += clipped.length + 1;
  }
  return { block: lines.join('\n'), count: lines.length };
}

/** The schema check: only entries that are well formed survive; the rest keep their template. */
export function parseSummaries(text: string, count: number): Map<number, SummaryItem> | undefined {
  const parsed = firstJsonObject(text) as { items?: unknown } | undefined;
  if (!parsed || !Array.isArray(parsed.items)) return undefined;
  const out = new Map<number, SummaryItem>();
  for (const raw of parsed.items) {
    const it = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const id = Number(it.id);
    const summary = typeof it.summary === 'string' ? oneLine(it.summary, 10_000) : '';
    const name = typeof it.name === 'string' ? oneLine(it.name, 10_000) : '';
    const urgency = typeof it.urgency === 'string' ? (it.urgency.toLowerCase() as Tone) : undefined;
    if (!Number.isInteger(id) || id < 1 || id > count || out.has(id)) continue;
    if (!summary || summary.length > MAX_SUMMARY_CHARS || name.length > MAX_NAME_CHARS || !urgency || !URGENCIES.includes(urgency)) continue;
    out.set(id, { name, summary, urgency });
  }
  return out.size === 0 ? undefined : out;
}

/** The summary model failed and the deterministic template stands: a mechanical fallback, so a report (the design notes, F5). */
function templateUsed(sample: string): void {
  resilience.report({ kind: 'summary_template', outcome: 'fell-back', attempts: 1, via: 'template', stage: 'summarize', sample });
}

export class EventSummarizer {
  private readonly cache = new Map<string, Map<number, SummaryItem>>();

  constructor(private readonly deps: SummarizerDeps) {}

  /** The events with better sentences where the model gave a valid one, otherwise as they came. Never throws. */
  async apply<T extends FeedEvent>(events: readonly T[]): Promise<T[]> {
    const cap = this.deps.maxChars();
    if (cap <= 0 || events.length === 0) return [...events];
    const { block, count } = buildEventsBlock(events, cap);
    if (count < events.length) this.deps.log(`[jobs-models] summary: ${events.length - count} event(s) beyond the ${cap}-character context keep their template`);
    const key = createHash('sha256').update(block).digest('hex');
    let items = this.cache.get(key);
    if (items) {
      this.deps.log(`[jobs-models] summary: the same ${count} event(s) as before, no request`);
    } else {
      try {
        this.deps.log(`[jobs-models] summary: asking the summarize model about ${count} event(s), ${block.length} characters (cap ${cap})`);
        const answer = await this.deps.ask.ask('event-summary', { EVENTS_BLOCK: block }, { maxValueChars: cap });
        if (!answer.ok) {
          this.deps.log(`[jobs-models] summary: template used (${answer.status}: ${answer.message})`);
          templateUsed(`${answer.status}: ${answer.message}`);
          return [...events];
        }
        items = parseSummaries(answer.text, count);
        if (!items) {
          this.deps.log('[jobs-models] summary: template used (the answer was not the JSON the prompt asks for)');
          templateUsed('the answer was not the JSON the prompt asks for');
          return [...events];
        }
        this.cache.set(key, items);
        if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
        if (items.size < count) this.deps.log(`[jobs-models] summary: ${count - items.size} of ${count} item(s) failed the schema and keep their template`);
      } catch (err) {
        this.deps.log(`[jobs-models] summary: template used (${err instanceof Error ? err.message : String(err)})`);
        templateUsed(err instanceof Error ? err.message : String(err));
        return [...events];
      }
    }
    const got = items;
    return events.map((e, i) => {
      const s = got.get(i + 1);
      if (!s) return e;
      // The model may raise an `info` event to `needs_you` or `good_news`; a tone the diff set deterministically is never changed.
      const tone: Tone = e.tone === 'info' ? s.urgency : e.tone;
      return { ...e, summary: s.summary, ...(s.name ? { name: s.name } : {}), tone };
    });
  }
}
