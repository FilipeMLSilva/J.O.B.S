// The `confluence` source: the wired `researchPages` over `jobs.confluence.spaces` (confluence/research.ts: page text through the secret scan,
// the injection label and the caps; one bad page is listed in `errors` and the rest still comes back). It searches by the ticket's words in each configured
// space and also reads the pages the ticket's own text links to. With no token the source says so in words ("Set Confluence token") and the run continues
// without it. READ-ONLY. No `vscode` import.

import { confluenceErrorCode } from '../../../confluence/errors.js';
import { researchPages } from '../../../confluence/research.js';
import { confluenceRefs } from '../../jiraContext.js';
import { capTotal } from '../../safety.js';
import type { ResearchBlock, ResearchBudget, ResearchSource, ResearchTicket } from '../../sources.js';
import { emptyReport, makeBlock, oneLineOf, searchTerms, ticketBody, type ResearchEnv } from '../sourceKit.js';

export const NOT_CONNECTED = 'Confluence is not connected. Run "J.O.B.S: Set Confluence token" to include it. The run goes on without it.';

export function createConfluenceSource(env: ResearchEnv): ResearchSource {
  return {
    id: 'confluence',
    async gather(_ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      const report = (env.reports.confluence = emptyReport());
      const access = env.confluence;
      if (!access || !access.hasToken()) {
        report.failed = true;
        report.notes.push(NOT_CONNECTED);
        report.oneLine = 'Set Confluence token: not connected, so Confluence was skipped';
        return [];
      }
      try {
        const terms = searchTerms(env.ticket, env.caps.maxTerms).slice(0, 8);
        const ids: string[] = [];
        const add = (id: string): void => {
          if (!ids.includes(id)) ids.push(id);
        };
        // Pages the ticket links to come first: the PO pointed at them.
        for (const ref of confluenceRefs(`${env.ticket.title}\n${ticketBody(env.ticket)}`)) add(ref);
        const spaces = access.spaces.length > 0 ? access.spaces : [undefined];
        for (const term of terms) {
          for (const space of spaces) {
            if (signal?.aborted) break;
            try {
              const hits = await access.reader.search({ query: term, ...(space ? { space } : {}), limit: 3 });
              for (const h of hits) add(h.id);
            } catch (err) {
              report.failures.push(`search "${term}"${space ? ` in ${space}` : ''}: ${confluenceErrorCode(err)}`);
            }
          }
        }
        const read = await researchPages(access.reader, ids, { maxPages: env.caps.maxPages, maxPageChars: env.caps.maxPageChars, maxTotalChars: env.caps.maxPageChars * env.caps.maxPages });
        for (const e of read.errors) report.failures.push(`page ${e.ref}: ${e.code}`);
        const blocks = read.pages.map((p) => {
          env.facts.pages.push({ id: p.id, title: p.title });
          return makeBlock('confluence', `Confluence: ${oneLineOf(p.title)} (space ${p.spaceKey}, version ${p.version})`, p.text, `page:${p.id}`, env.caps.maxPageChars, p.flags);
        });
        if (blocks.length === 0) {
          report.oneLine = `nothing found in Confluence for: ${terms.join(', ') || 'no search words'}`;
          return [];
        }
        report.citation = blocks[0]!.ref;
        report.oneLine = `${read.pages[0]!.title} · ${blocks.length} page${blocks.length === 1 ? '' : 's'} read`;
        return capTotal(blocks, budget.maxChars);
      } catch (err) {
        report.failed = true;
        report.failures.push(confluenceErrorCode(err));
        report.oneLine = `Confluence could not be read: ${report.failures[0]}`;
        return [];
      }
    },
  };
}
