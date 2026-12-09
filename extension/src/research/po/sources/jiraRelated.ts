// The `jira-related` source: what Jira already says. Links, sub-tasks and comments of the ticket (the existing `research/jiraContext.ts`, through
// its own safety pass), the siblings in the same epic, and SIMILAR TICKETS by text search in the project (possible duplicates, prior decisions, earlier rejected
// attempts), each with its status and resolution. The structured similar-ticket facts also go to `facts.similar`, where the deterministic duplicate rule reads
// them. READ-ONLY (`search`, `issue`, `researchContext`). A draft with no Jira key yet has no links or comments to read. No `vscode` import.

import { jiraContextSource } from '../../jiraContext.js';
import { capTotal } from '../../safety.js';
import type { ResearchBlock, ResearchBudget, ResearchSource, ResearchTicket } from '../../sources.js';
import { emptyReport, guarded, makeBlock, oneLineOf, searchTerms, type ResearchEnv, type SimilarTicket } from '../sourceKit.js';
import { similarity } from '../similarity.js';

const REAL_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const nameOf = (v: unknown): string => (v && typeof v === 'object' ? str((v as { name?: unknown }).name) : '');

/** What this raw issue says, as far as research needs it. */
export function similarFrom(raw: Record<string, unknown>, ticket: { title: string; body: string }, epicField?: string): SimilarTicket {
  const f = (raw['fields'] ?? {}) as Record<string, unknown>;
  const summary = str(f['summary']);
  const description = str(f['description']);
  const components = Array.isArray(f['components']) ? (f['components'] as unknown[]).map(nameOf).filter((x) => x.length > 0) : [];
  const epic = (epicField ? str(f[epicField]) : '') || str((f['parent'] as { key?: unknown } | undefined)?.key);
  const resolution = nameOf(f['resolution']);
  return {
    key: str(raw['key']),
    summary,
    status: nameOf(f['status']),
    ...(resolution ? { resolution } : {}),
    components,
    ...(epic ? { epic } : {}),
    text: `${summary}\n${description}`,
    similarity: similarity(`${ticket.title}\n${ticket.body}`, `${summary}\n${description}`),
  };
}

export function createJiraRelatedSource(env: ResearchEnv): ResearchSource {
  return {
    id: 'jira-related',
    async gather(ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      const report = (env.reports['jira-related'] = emptyReport());
      const jira = env.jira;
      if (!jira) {
        report.failed = true;
        report.oneLine = 'Jira is not connected, so related tickets were not read';
        return [];
      }
      const blocks: ResearchBlock[] = [];
      try {
        // The ticket's own links, sub-tasks and comments (a ticket that exists in Jira).
        if (REAL_KEY.test(ticket.key)) {
          const own = await guarded(report, `links and comments of ${ticket.key}`, () => jiraContextSource(jira as Parameters<typeof jiraContextSource>[0]).gather(ticket, budget, signal));
          if (own) blocks.push(...own);
        }
        const epicField = await guarded(report, 'the epic field', async () => (await jira.fields()).find((x) => x.name === 'Epic Link')?.id);
        const project = env.ticket.project;
        const mine = { title: env.ticket.title, body: env.ticket.what };
        const seen = new Set<string>([ticket.key]);
        const found: SimilarTicket[] = [];
        // Siblings in the same epic.
        if (env.ticket.epic && /^[A-Z][A-Z0-9_]*-\d+$/.test(env.ticket.epic)) {
          const page = await guarded(report, `siblings in ${env.ticket.epic}`, () => jira.search({ jql: `"Epic Link" = ${env.ticket.epic} AND key != ${ticket.key} ORDER BY updated DESC`, fields: ['summary', 'description', 'status', 'resolution', 'components', 'parent'], maxResults: 8 }));
          for (const raw of page?.issues ?? []) {
            const s = similarFrom(raw, mine, epicField);
            if (!s.key || seen.has(s.key)) continue;
            seen.add(s.key);
            found.push({ ...s, epic: s.epic ?? env.ticket.epic });
          }
        }
        // Similar tickets by text in the project.
        const terms = searchTerms(env.ticket, 5).filter((t) => /^[a-z0-9]+$/.test(t));
        if (terms.length > 0 && /^[A-Z][A-Z0-9_]*$/.test(project)) {
          const jql = `project = ${project} AND key != ${ticket.key} AND (${terms.map((t) => `text ~ "${t}"`).join(' OR ')}) ORDER BY updated DESC`;
          const page = await guarded(report, 'similar tickets', () => jira.search({ jql, fields: ['summary', 'description', 'status', 'resolution', 'components', 'parent'], maxResults: 20 }));
          for (const raw of page?.issues ?? []) {
            const s = similarFrom(raw, mine, epicField);
            if (!s.key || seen.has(s.key)) continue;
            seen.add(s.key);
            found.push(s);
          }
        }
        found.sort((a, b) => b.similarity - a.similarity || a.key.localeCompare(b.key));
        const kept = found.slice(0, env.caps.maxSimilar);
        env.facts.similar = kept;
        for (const s of kept) {
          const same = env.ticket.epic && s.epic === env.ticket.epic ? 'same epic' : s.components.length > 0 ? `component ${s.components.join(', ')}` : 'no component';
          blocks.push(
            makeBlock('jira-related', `${s.key} [${s.status || 'unknown status'}${s.resolution ? `, ${s.resolution}` : ''}] - ${oneLineOf(s.summary).slice(0, 100)} (${same}, ${Math.round(s.similarity * 100)}% alike)`, s.text, `ticket:${s.key}`, env.caps.maxBlockChars),
          );
        }
        if (blocks.length === 0) {
          report.oneLine = 'nothing found: no linked, epic or similar ticket in Jira';
          return [];
        }
        const first = kept[0];
        report.citation = first ? `ticket:${first.key}` : blocks[0]!.ref;
        report.oneLine = first ? `${first.key} · ${oneLineOf(first.summary).slice(0, 70)} [${first.status}] · ${kept.length} related` : `${blocks.length} link${blocks.length === 1 ? '' : 's'} and comment${blocks.length === 1 ? '' : 's'} on the ticket`;
        return capTotal(blocks, budget.maxChars);
      } catch (err) {
        report.failed = true;
        report.failures.push(err instanceof Error ? err.message : String(err));
        report.oneLine = `Jira could not be read: ${report.failures[0]!.slice(0, 120)}`;
        return capTotal(blocks, budget.maxChars);
      }
    },
  };
}
