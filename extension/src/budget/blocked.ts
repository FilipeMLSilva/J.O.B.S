// An administrator's or organisation's Copilot budget can block a call that J.O.B.S's own credit
// caps would have allowed (a user-level budget of 0, an exhausted pool, an organisation spending limit). `vscode.lm` reports that as
// a `LanguageModelError` with code `Blocked`, or as a message that says the budget or credits are out. That is a budget event, not a
// mystery failure: it is reported (breakage report) and raised again as a plain-language error. Nothing here retries; waiting or
// asking the administrator is the only way out. `vscode`-free.

import { resilience, type ResilienceSink } from '../resilience/report.js';

const BLOCK_WORDS = new RegExp(
  [
    'out of (?:ai )?(?:credits?|quota|budget)',
    'no (?:ai )?credits?(?: remaining| left| available)?',
    'insufficient (?:ai )?(?:credits?|quota|budget)',
    'credits? (?:are |is |have been |has been )?(?:exhausted|used(?: up)?|depleted|exceeded)',
    '(?:ai )?credits? (?:limit|cap)(?: (?:is |was |has been )?(?:exceeded|reached|hit))?',
    '(?:budget|quota)s? (?:is |are |has |have |been |was )*(?:exceeded|reached|exhausted|used up|depleted)',
    '(?:exceeded|reached|hit) (?:your |the |its |an? )?(?:\\w+ ){0,2}(?:budget|quota|spending limit|credit limit)',
    '(?:monthly |premium |usage |request )?quota (?:exceeded|limit|reached|exhausted)',
    '(?:organi[sz]ation(?:al)? |user(?:-level)? |monthly )?spending limit',
    '(?:organi[sz]ation(?:al)?|user(?:-level)?|admin(?:istrator)?) budget (?:of 0|is 0|is zero)',
  ].map((p) => `\\b${p}\\b`).join('|'),
  'i',
);

/** True for a refusal that comes from the administrator's or the organisation's budget (or quota), not from a bug. */
export function isAdminBudgetBlock(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && code.toLowerCase() === 'blocked') return true;
  return BLOCK_WORDS.test(err.message);
}

export class AdminBudgetBlockedError extends Error {
  constructor(readonly original: string) {
    super(
      `Copilot refused this request because an administrator or organisation budget is used up or blocks you (not a J.O.B.S cap). Nothing was retried. Ask your Copilot administrator to raise your user-level budget or the organisation limit, or wait for the billing period to roll over. Copilot said: ${original}`,
    );
    this.name = 'AdminBudgetBlockedError';
  }
}

/** Writes the breakage report and returns the error to throw in place of the raw one. Never throws itself. */
export function adminBudgetBlock(err: unknown, where: string, sink: ResilienceSink = resilience): AdminBudgetBlockedError {
  const text = err instanceof Error ? ((err as { code?: unknown }).code ? `${String((err as { code?: unknown }).code)}: ${err.message}` : err.message) : String(err);
  try {
    sink.report({ kind: 'model_fallback', outcome: 'gave-up', attempts: 1, via: 'none', subject: 'admin-budget-blocked', stage: where, sample: text });
  } catch {
    // reporting never breaks what it reports on
  }
  return new AdminBudgetBlockedError(text);
}
