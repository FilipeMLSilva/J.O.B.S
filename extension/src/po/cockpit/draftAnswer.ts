// Finish (B2.1, B2.5): what a research run says to the two cards that wait on an answer.
//   - A developer's question: the researched answer, drafted into the quick-reply box for the person to edit and send (never sent by itself). Partial until the run is done; when the run could
//     not settle it, the card offers "Tag Refine by Devs" first, so the PO is never asked to guess at a technical question.
//   - A story that moved back with no reason given: the card leads with the reason research found (or says research found nothing).
// Pure; the words are the findings' own plain-language `meaning`, never a citation or a file name.

import type { Finding, RunSnapshot } from '../../research/po/types.js';

export interface DraftedAnswer {
  /** The words for the reply box ('' while there is nothing to say yet). */
  text: string;
  /** At least one finding the research settled (not overruled): the PO can answer from it. */
  settled: boolean;
  /** The answer is from a run that did not finish (Answer now, Stop, a place that failed, a cap), or is still going. */
  partial: boolean;
  /** The run is going: Answer now drafts from what is found so far. */
  running: boolean;
  /** For a story that moved back: the reason research found, in one line. */
  why?: string;
}

const SEVERITY: Record<Finding['severity'], number> = { blocker: 0, 'should-fix': 1, note: 2 };

export function researchedAnswer(s: RunSnapshot, overruled: ReadonlySet<string> = new Set()): DraftedAnswer {
  const running = s.status === 'running' || s.status === 'pending';
  const stands = s.findings.filter((f) => !overruled.has(f.id)).sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
  const settled = stands.some((f) => f.confidence === 'settled');
  const partial = running || s.partial;
  const lines = stands.slice(0, 4).map((f) => `- ${f.meaning.replace(/\s+/g, ' ').trim()}${f.confidence === 'inconclusive' ? ' (not settled by research: a developer should confirm)' : ''}`);
  const text = lines.length === 0 ? '' : `${partial ? '[Partial: research did not read every place.] ' : ''}From the code, its history and the docs:\n${lines.join('\n')}`;
  const top = stands[0];
  return { text, settled, partial, running, why: top ? `${top.meaning.replace(/\s+/g, ' ').trim()} (from research)` : running ? undefined : 'Research found nothing that explains it.' };
}
