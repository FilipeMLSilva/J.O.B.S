// The words a ticket is searched by. `code` favours identifiers (camelCase, snake_case, dotted names: the code area);
// `domain` favours plain words that recur (the business language). Pure; the same ticket always gives the same terms.

import type { ResearchTicket } from './sources.js';

const STOP = new Set(['about', 'above', 'after', 'again', 'also', 'always', 'because', 'before', 'being', 'between', 'could', 'every', 'given', 'other', 'should', 'since', 'their', 'there', 'these', 'those', 'through', 'under', 'until', 'using', 'which', 'while', 'would', 'where', 'when', 'then', 'with', 'without', 'ticket', 'story', 'user', 'users', 'system', 'must', 'shall', 'able', 'acceptance', 'criteria', 'want', 'that', 'this', 'from', 'have', 'will', 'need', 'needs']);

export type TermKind = 'code' | 'domain';

export function researchTerms(ticket: Pick<ResearchTicket, 'title' | 'description'>, kind: TermKind = 'code', max = 6): string[] {
  const title = ticket.title ?? '';
  const text = `${title}\n${title}\n${ticket.description ?? ''}`;
  const score = new Map<string, number>();
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_.-]{3,}/g)) {
    const w = m[0].replace(/[.-]+$/, '');
    const lower = w.toLowerCase();
    if (lower.length < 4 || STOP.has(lower) || /^\d/.test(lower)) continue;
    const identifier = /[a-z][A-Z]/.test(w) || /_/.test(w) || /[a-z]\.[a-z]/.test(w);
    const weight = kind === 'code' ? (identifier ? 3 : 1) : identifier ? 1 : 2;
    score.set(lower, (score.get(lower) ?? 0) + weight);
  }
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([w]) => w);
}
