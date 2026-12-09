// The `itsm` research source (Dev and Review profiles): the ITSM ticket(s) that stand for the Jira ticket, read from ServiceNow so the
// planner and the code writer see what the caller reported. READ-ONLY: one record read and one journal read per ITSM ticket, at most 2 tickets.
//   - which ones: the stored ITSM <-> Jira links (itsm/links.ts, `linked`) first, then the ITSM numbers the ticket's own text names;
//   - what: short description, description, state and priority, and the latest comments and work notes (capped);
//   - none named: [] and no call. ServiceNow not configured or signed out: [] and ONE trace line; the client given here never opens a
//     sign-in (the editor passes one without the browser login). Never throws. No `vscode` import.

import { numbersIn } from '../itsm/links.js';
import { SnowAuthError, SnowForbiddenError, SnowHtmlError, SnowLoginNeeded, SnowNotConfigured, SnowNotFound, SnowTokenError } from '../servicenow/errors.js';
import type { SnowJournalEntry, SnowRecord } from '../servicenow/types.js';
import { RECORD_NUMBER, tableForNumber } from '../servicenow/types.js';
import { addFlag, capTotal, cutText, EpisodeOnce, errorText, safeLabel, safetyPass } from './safety.js';
import type { ResearchBlock, ResearchBudget, ResearchFlag, ResearchSource, ResearchTicket } from './sources.js';

/** What the source uses of the ServiceNow client (servicenow/client.ts). */
export interface ItsmResearchReader {
  find(ref: string, table?: string, fields?: readonly string[]): Promise<{ table: string; record: SnowRecord }>;
  journal(sysId: string, max?: number, table?: string): Promise<SnowJournalEntry[]>;
}

export interface ItsmSourceDeps {
  /** Undefined while ITSM is off. */
  client: () => ItsmResearchReader | undefined;
  /** The ITSM numbers recorded as this Jira key's counterpart. */
  linked?: (jiraKey: string) => readonly string[];
  report: (what: string) => void;
  trace?: (line: string) => void;
  /** ITSM tickets read at most. Default 2. */
  maxTickets?: number;
  /** Comments and work notes read per ticket. Default 4. */
  maxEntries?: number;
  /** Characters kept of one ticket. Default 1_500. */
  maxTicketChars?: number;
}

export const ITSM_FIELDS = ['number', 'short_description', 'description', 'state', 'priority', 'sys_updated_on'] as const;

/** The ITSM numbers to read for a ticket: the stored links first, then the numbers its text names (known ITSM prefixes only). Pure. */
export function itsmNumbersFor(ticket: Pick<ResearchTicket, 'key' | 'title' | 'description'>, linked: readonly string[], max = 2): string[] {
  const out: string[] = [];
  const named = numbersIn(`${ticket.title ?? ''}\n${ticket.description ?? ''}`).filter((n) => tableForNumber(n) !== undefined);
  for (const n of [...linked.map((x) => x.trim().toUpperCase()), ...named]) {
    if (RECORD_NUMBER.test(n) && !out.includes(n)) out.push(n);
  }
  return out.slice(0, max);
}

const signedOut = (err: unknown): boolean =>
  err instanceof SnowNotConfigured || err instanceof SnowLoginNeeded || err instanceof SnowAuthError || err instanceof SnowTokenError || err instanceof SnowHtmlError || (err instanceof Error && err.name === 'ItsmNotConfigured');

const shown = (r: SnowRecord, k: string): string => (r[k]?.display || r[k]?.value || '').trim();
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** The block text of one ITSM ticket. Pure. */
export function itsmText(record: SnowRecord, journal: readonly SnowJournalEntry[], maxEntryChars = 400): string {
  const head = [shown(record, 'state') && `state ${shown(record, 'state')}`, shown(record, 'priority') && `priority ${shown(record, 'priority')}`, shown(record, 'sys_updated_on') && `updated ${shown(record, 'sys_updated_on')}`].filter(Boolean).join(' · ');
  const lines = [
    ...(head ? [head] : []),
    ...(shown(record, 'short_description') ? [`Short description: ${oneLine(shown(record, 'short_description'))}`] : []),
    ...(shown(record, 'description') ? [`Description: ${cutText(shown(record, 'description'), 1_200).text}`] : []),
  ];
  if (journal.length > 0) {
    lines.push('Latest comments and work notes (newest first):');
    for (const e of journal) lines.push(`- ${e.at || '?'}${e.by ? ` by ${e.by}` : ''} (${e.field === 'work_notes' ? 'work note' : 'comment'}): ${cutText(oneLine(e.text), maxEntryChars).text}`);
  }
  return lines.join('\n');
}

export function createItsmSource(deps: ItsmSourceDeps): ResearchSource {
  const episode = new EpisodeOnce(deps.report);
  const trace = (l: string): void => {
    try {
      deps.trace?.(`[jobs-research] ${l}`);
    } catch {
      // a broken trace never breaks research
    }
  };
  return {
    id: 'itsm',
    async gather(ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      try {
        let linked: readonly string[] = [];
        try {
          linked = deps.linked?.(ticket.key) ?? [];
        } catch {
          linked = []; // a lost link store only leaves the text scan
        }
        const numbers = itsmNumbersFor(ticket, linked, deps.maxTickets ?? 2);
        if (numbers.length === 0) return [];
        const client = deps.client();
        if (!client) {
          trace(`ITSM: ${numbers.join(', ')} named, but ITSM is off; skipped`);
          return [];
        }
        const blocks: ResearchBlock[] = [];
        const missed: string[] = [];
        for (const n of numbers) {
          if (signal?.aborted) break;
          let found: { table: string; record: SnowRecord };
          try {
            found = await client.find(n, undefined, ITSM_FIELDS);
          } catch (err) {
            if (signedOut(err)) {
              trace('ITSM: ServiceNow is not configured or not signed in; skipped (sign in from the J.O.B.S cockpit)');
              return [];
            }
            if (err instanceof SnowNotFound || err instanceof SnowForbiddenError) {
              missed.push(`${n} (not found or not readable)`);
              continue;
            }
            throw err;
          }
          const sysId = found.record.sys_id?.value ?? '';
          const journal = sysId ? await client.journal(sysId, deps.maxEntries ?? 4, found.table).catch(() => [] as SnowJournalEntry[]) : [];
          blocks.push(itsmBlock(n, found.record, journal, deps.maxTicketChars ?? 1_500));
        }
        if (missed.length > 0) trace(`ITSM: ${missed.join(', ')}`);
        episode.ok();
        return capTotal(blocks, budget.maxChars);
      } catch (err) {
        episode.failed(`itsm research: ${errorText(err).slice(0, 200)}`);
        trace(`ITSM: could not be read (${safeLabel(errorText(err)).text.slice(0, 200)})`);
        return [];
      }
    },
  };
}

function itsmBlock(number: string, record: SnowRecord, journal: readonly SnowJournalEntry[], max: number): ResearchBlock {
  const title = safeLabel(`ITSM ${number}: ${oneLine(shown(record, 'short_description')).slice(0, 100) || '(no short description)'}`);
  const safe = safetyPass(itsmText(record, journal));
  const flags: ResearchFlag[] = [...safe.flags];
  if (title.redacted) addFlag(flags, 'secret-redacted');
  const cut = cutText(safe.text, max);
  if (cut.truncated) addFlag(flags, 'truncated');
  return { source: 'itsm', title: title.text, text: cut.text, ref: number, flags };
}
