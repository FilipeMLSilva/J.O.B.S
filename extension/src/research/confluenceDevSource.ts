// The `confluence` research source for the Dev pipeline (the PO side has its own, research/po/sources/confluenceSource.ts). READ-ONLY:
//   1. the pages the ticket links to (`confluenceRefs`: the person pointed at them), first;
//   2. then, only when `jobs.confluence.spaces` is set, one search per space (at most 3) by the ticket's words (`researchTerms`).
// The pages are read with `researchPages` (secret mask, injection flag, caps): at most 3 pages of about 1 000 characters each.
// Nothing to look for: [] and no call. Not connected (no address or token): [] and ONE trace line, the run goes on. Never throws.
// No `vscode` import.

import { confluenceErrorCode } from '../confluence/errors.js';
import { researchPages, type ConfluenceResearchReader } from '../confluence/research.js';
import { confluenceRefs } from './jiraContext.js';
import { capTotal, EpisodeOnce, errorText, safeLabel } from './safety.js';
import type { ResearchBlock, ResearchBudget, ResearchFlag, ResearchSource, ResearchTicket } from './sources.js';
import { researchTerms } from './terms.js';

export interface ConfluenceDevAccess {
  reader: ConfluenceResearchReader;
  /** `jobs.confluence.spaces`. */
  spaces: () => readonly string[];
  /** An address and a token are set. */
  connected: () => Promise<boolean> | boolean;
}

export interface ConfluenceDevSourceDeps {
  /** Undefined when the editor has no Confluence wiring. */
  confluence: () => ConfluenceDevAccess | undefined;
  report: (what: string) => void;
  trace?: (line: string) => void;
  maxPages?: number;
  maxPageChars?: number;
}

export const CONFLUENCE_DEV_NOT_CONNECTED = 'Confluence: not connected, skipped (run "J.O.B.S: Set Confluence token" to include it)';

const MAX_SPACES = 3;
const MAX_TERMS = 3;

/** One CQL query: the ticket's words OR-ed (the words are letters, digits, `_ . -` only, so nothing breaks out of the quotes). */
export function devSearchCql(terms: readonly string[]): string | undefined {
  const words = terms.filter((t) => /^[A-Za-z0-9_.-]+$/.test(t)).slice(0, MAX_TERMS);
  if (words.length === 0) return undefined;
  return `type = page AND (${words.map((w) => `text ~ "${w}"`).join(' OR ')})`;
}

export function createConfluenceDevSource(deps: ConfluenceDevSourceDeps): ResearchSource {
  const episode = new EpisodeOnce(deps.report);
  const trace = (l: string): void => {
    try {
      deps.trace?.(`[jobs-research] ${l}`);
    } catch {
      // a broken trace never breaks research
    }
  };
  const maxPages = deps.maxPages ?? 3;
  const maxPageChars = deps.maxPageChars ?? 1_000;
  return {
    id: 'confluence',
    async gather(ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      try {
        const linked = confluenceRefs(`${ticket.title ?? ''}\n${ticket.description ?? ''}`);
        const access = deps.confluence();
        const spaces = (access?.spaces() ?? []).filter((s) => /^[~A-Za-z0-9_-]{1,255}$/.test(s)).slice(0, MAX_SPACES);
        const cql = spaces.length > 0 ? devSearchCql(researchTerms(ticket, 'domain', MAX_TERMS)) : undefined;
        if (linked.length === 0 && !cql) return [];
        if (!access || !(await access.connected())) {
          trace(CONFLUENCE_DEV_NOT_CONNECTED);
          return [];
        }
        const ids: string[] = [];
        const add = (id: string): void => {
          if (id && !ids.includes(id)) ids.push(id);
        };
        for (const ref of linked) add(ref);
        const failures: string[] = [];
        if (cql && ids.length < maxPages) {
          for (const space of spaces) {
            if (signal?.aborted) break;
            try {
              for (const h of await access.reader.search({ query: cql, space, limit: maxPages })) add(h.id);
            } catch (err) {
              failures.push(`search in ${space}: ${confluenceErrorCode(err)}`);
            }
          }
        }
        if (ids.length === 0 || signal?.aborted) {
          if (failures.length > 0) trace(`Confluence: ${failures.join('; ')}`);
          return [];
        }
        const read = await researchPages(access.reader, ids, { maxPages, maxPageChars, maxTotalChars: Math.min(budget.maxChars, maxPages * maxPageChars) });
        for (const e of read.errors) failures.push(`page ${safeLabel(e.ref).text.slice(0, 60)}: ${e.code}`);
        if (failures.length > 0) trace(`Confluence: ${failures.join('; ')}`);
        episode.ok();
        const blocks = read.pages.map((p): ResearchBlock => {
          const title = safeLabel(`Confluence: ${p.title.replace(/\s+/g, ' ').trim().slice(0, 120)} (space ${p.spaceKey}, version ${p.version})`);
          const flags: ResearchFlag[] = [...p.flags];
          if (title.redacted && !flags.includes('secret-redacted')) flags.push('secret-redacted');
          return { source: 'confluence', title: title.text, text: p.text, ref: `page:${p.id}`, flags };
        });
        return capTotal(blocks, budget.maxChars);
      } catch (err) {
        episode.failed(`confluence research: ${errorText(err).slice(0, 200)}`);
        trace(`Confluence: could not be read (${confluenceErrorCode(err)})`);
        return [];
      }
    },
  };
}
