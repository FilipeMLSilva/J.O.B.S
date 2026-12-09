// One Jira research read per ticket per run. The Jira source and the sensitive-ticket scan both need the ticket's
// comments, links, sub-tasks and attachments (`researchContext`); this wraps the port so the two share ONE GET when they
// ask for the same ticket within `ttlMs`. A failed read is not kept, so the next caller tries again. No `vscode` import.

import type { JiraResearchContext } from '../jira/research.js';
import type { JiraReadPort } from '../jira/types.js';

export type ResearchReader = Pick<JiraReadPort, 'researchContext' | 'attachmentText'>;

export function memoResearch(jira: ResearchReader, ttlMs = 60_000, now: () => number = Date.now): ResearchReader {
  const kept = new Map<string, { at: number; read: Promise<JiraResearchContext> }>();
  return {
    researchContext(key, opts) {
      const id = `${key}\u0000${opts?.maxComments ?? ''}`;
      const hit = kept.get(id);
      if (hit && now() - hit.at < ttlMs) return hit.read;
      const read = jira.researchContext(key, opts);
      kept.set(id, { at: now(), read });
      read.catch(() => {
        if (kept.get(id)?.read === read) kept.delete(id);
      });
      return read;
    },
    attachmentText: (att, maxBytes) => jira.attachmentText(att, maxBytes),
  };
}
