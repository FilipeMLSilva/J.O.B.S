//

const MONEY = String.raw`(?:[$€£]\s?\d[\d.,]*|\d[\d.,]*\s?(?:USD|EUR|GBP|dollars?|euros?))`;

const PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: 'a budget word', re: /\b(?:remaining|copilot|j\.?o\.?b\.?s|ai|monthly|token|model)\s+(?:budget|spend(?:ing)?|cost|credits?)\b/i },
  { name: 'AI Credits', re: /\bAI\s+Credits?\b/i },
  { name: 'a figure beside "left", "used", "remaining" or "of the"', re: new RegExp(String.raw`${MONEY}\s*(?:left|used|remaining|spent|of\s+the\s+${MONEY}|of\s+${MONEY}|/\s*${MONEY})`, 'i') },
  { name: 'an estimate with a figure', re: new RegExp(String.raw`\bestimate[d]?\b[^.\n]{0,24}${MONEY}`, 'i') },
  { name: 'spend with a figure', re: new RegExp(String.raw`\b(?:spend|spent|spending)\b[^.\n]{0,40}(?:${MONEY}|\d+\s+credits?)|(?:${MONEY}|\d+\s+credits?)[^.\n]{0,40}\b(?:spend|spent|spending)\b`, 'i') },
  { name: 'credits used', re: /\b\d+(?:[.,]\d+)?\s+credits?\s+(?:used|spent|left|remaining)\b/i },
];

/** The first thing in `text` that is spend or budget, as a short phrase for the person ("a budget word"), or undefined when the text is clean. */
export function spendIn(text: string): string | undefined {
  for (const p of PATTERNS) if (p.re.test(text)) return p.name;
  return undefined;
}

export class SpendInTextError extends Error {
  constructor(readonly where: string, readonly found: string) {
    super(`Not written: the ${where} contains spend or budget (${found}). J.O.B.S never puts what it spends, or what is left of the budget, into a ticket. Take it out and try again.`);
    this.name = 'SpendInTextError';
  }
}

/** Throws when any of the named texts carries spend or budget. `texts` maps where it will go ("comment", "resolution notes") to its text. */
export function assertNoSpend(texts: Readonly<Record<string, string | undefined>>): void {
  for (const [where, t] of Object.entries(texts)) {
    const found = t ? spendIn(t) : undefined;
    if (found) throw new SpendInTextError(where, found);
  }
}
