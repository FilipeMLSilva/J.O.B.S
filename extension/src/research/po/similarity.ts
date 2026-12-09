// Text similarity for "is this ticket nearly the same as another?" Deterministic, no model: the share of content words two texts have in common.
// Pure. Used by the jira-related source (to rank candidates) and by the duplicate rule (`rules.ts`).

const STOP = new Set(['that', 'this', 'with', 'from', 'have', 'will', 'should', 'when', 'then', 'they', 'them', 'their', 'there', 'than', 'into', 'also', 'must', 'able', 'want', 'need', 'needs', 'user', 'users', 'ticket', 'story', 'given', 'customer', 'customers', 'page', 'make', 'sure', 'what', 'which', 'while', 'been', 'being', 'more', 'only', 'each', 'every', 'does', 'doesnt', 'before', 'after', 'about', 'would', 'could', 'such', 'these', 'those', 'where', 'your', 'ours', 'were', 'show', 'shows']);

/** The content words of a text: lower-case, 4+ letters, no stop words, a trailing plural `s` removed. */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[a-z][a-z0-9]{3,}/g)) {
    let w = m[0];
    if (STOP.has(w)) continue;
    if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
    out.add(w);
  }
  return out;
}

/** Jaccard overlap of two texts' content words, 0..1. Two empty texts are 0, never 1. */
export function similarity(a: string, b: string): number {
  const x = contentWords(a);
  const y = contentWords(b);
  if (x.size === 0 || y.size === 0) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}
