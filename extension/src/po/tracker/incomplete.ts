//

import { definitionOfReady } from '../../research/po/readiness.js';
import type { AcChecker } from '../../research/po/acChecker.js';
import { pillOfKind } from './pill.js';
import type { TrackerIssue, TrackerItem } from './types.js';

/** The lines that are about the TICKET's content (research is about what the PO does next, so it is not a reason to call a ticket unfinished). */
const CONTENT_LINES = new Set(['intent', 'testable', 'edge-cases', 'classification']);

/** What the ticket lacks, in plain words; [] when it meets the content lines. */
export async function missingOf(issue: TrackerIssue, o: { acChecker?: AcChecker } = {}): Promise<string[]> {
  if (!issue.text) return [];
  const r = definitionOfReady({ text: issue.text, overrules: [] });
  const out = r.lines.filter((l) => CONTENT_LINES.has(l.id) && l.state === 'open').map((l) => l.detail.replace(/\.$/, ''));
  if (o.acChecker && issue.text.accs.length > 0) {
    const vague: string[] = [];
    for (const [n, ac] of issue.text.accs.entries()) {
      const words = await o.acChecker.vague(ac).catch(() => undefined);
      if (words && words.length > 0) vague.push(`criterion ${n + 1} (${words.slice(0, 2).join(', ')})`);
    }
    if (vague.length > 0) out.push(`${vague.length === 1 ? 'a criterion is' : 'criteria are'} vague and cannot be tested: ${vague.join('; ')}`);
  }
  return out;
}

export interface IncompleteDeps {
  /** Keys J.O.B.S created (the creation book): never judged. */
  createdKeys: ReadonlySet<string>;
  /** Labels that say the PO already passed a ticket on (backlog-ready): never raised again. */
  passedLabels: readonly string[];
  acChecker?: AcChecker;
}

const sentence = (items: readonly string[]): string => items.map((m, i) => (i === 0 ? m.charAt(0).toUpperCase() + m.slice(1) : m)).join('. ') + '.';

/** One `incomplete` Needs you item per unfinished ticket made outside J.O.B.S. */
export async function incompleteItems(backlog: readonly TrackerIssue[], d: IncompleteDeps): Promise<TrackerItem[]> {
  const passed = new Set(d.passedLabels.map((l) => l.toLowerCase()));
  const out: TrackerItem[] = [];
  for (const i of backlog) {
    if (!i.text || i.viaJobs || d.createdKeys.has(i.key)) continue;
    if (i.labels.some((l) => passed.has(l.toLowerCase()))) continue;
    const missing = await missingOf(i, d.acChecker ? { acChecker: d.acChecker } : {});
    if (missing.length === 0) continue;
    out.push({
      id: `needs-you:${i.key}`,
      group: 'needs-you',
      kind: 'incomplete',
      key: i.key,
      project: i.project,
      title: i.summary,
      ...pillOfKind('incomplete'),
      detail: sentence(missing).slice(0, 140),
      missing,
      priority: i.priorityRank,
      since: i.createdAt,
      updatedAt: i.updatedAt,
    });
  }
  return out;
}
