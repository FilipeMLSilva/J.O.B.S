// The wizard's Budget portal step (optional, like ITSM's "I don't use ITSM", but it ASKS first: "Do you have a developer portal budget to
// follow?"). `vscode`-free. "Yes" shows the portal settings (`jobs.budget.portal.*`, budget/vscodePortal.ts portalSettings), a save, the sign-in
// (the existing command `jobs.budget.portalSignIn`: 2.5.4, the portal opens in VS Code's browser and the person signs in there) and a test read (`jobs.budget.refreshPortal`, then the hub's answer).
// "I don't have one" sets `jobs.budget.portal.enabled` to false: the cockpit then shows no budget bar and no "Budget Login is Stale".
// Field report: people know the PAGE where they see their budget, not its data address. "Yes" now asks for that page's link, and "Find my
// budget" (budget/portalDiscovery.ts) opens it with the sign-in and finds the rest in the page's traffic; the addresses stay under Details.

import type { BudgetSource } from '../budget/source.js';
import { usd } from '../budget/spend.js';
import type { PortalDiscoveryReport } from '../budget/portalDiscovery.js';
import type { ResultLine } from './wizardModel.js';

/** The settings the step writes, and the Setup agent may write (lmtools/setupTools.ts reads this list). */
export const BUDGET_SETTINGS = [
  'jobs.budget.portal.enabled',
  'jobs.budget.portal.url',
  'jobs.budget.portal.budgetPath',
  'jobs.budget.portal.tokenUrl',
  'jobs.budget.portal.clientId',
  'jobs.budget.portal.loginPath',
] as const;

export const BUDGET_ENABLED_SETTING = 'jobs.budget.portal.enabled';
export const BUDGET_URL_SETTING = 'jobs.budget.portal.url';
export const BUDGET_PATH_SETTING = 'jobs.budget.portal.budgetPath';
export const BUDGET_TOKEN_URL_SETTING = 'jobs.budget.portal.tokenUrl';
export const BUDGET_CLIENT_ID_SETTING = 'jobs.budget.portal.clientId';
export const BUDGET_LOGIN_PATH_SETTING = 'jobs.budget.portal.loginPath';

export const BUDGET_QUESTION = 'Do you have a developer portal budget to follow?';

/** What the person answered: not yet, yes (set it up), or no portal budget. */
export type BudgetChoice = 'ask' | 'yes' | 'no';

export interface BudgetTestRead {
  ok: boolean;
  /** One sentence for the page: what is left, or why the portal could not be read. */
  text: string;
}

/** What the step needs of the host (wizardPanel.ts runs the two budget commands and reads the hub; a test passes a fake). */
export interface BudgetWizardPort {
  /** The portal sign-in (the person signs in in VS Code's browser): `jobs.budget.portalSignIn`. */
  signIn(): Promise<void>;
  /** One read of the portal (`jobs.budget.refreshPortal`), then the hub's answer. */
  testRead(): Promise<BudgetTestRead>;
  /** "Find my budget": opens the page link with the sign-in and watches its traffic (budget/portalDiscovery.ts). Absent: not in this window. */
  discover?(link: string): Promise<PortalDiscoveryReport>;
}

/** The settings "Find my budget" saves: the portal on, its origin and page, and what the page's traffic gave. Never a token. */
export function discoverySettings(r: PortalDiscoveryReport): [string, string | boolean][] {
  if (!r.origin) return [];
  return [
    [BUDGET_ENABLED_SETTING, true],
    [BUDGET_URL_SETTING, r.origin],
    [BUDGET_LOGIN_PATH_SETTING, r.loginPath || '/'],
    ...(r.budgetPath ? [[BUDGET_PATH_SETTING, r.budgetPath] as [string, string]] : []),
    ...(r.tokenUrl ? [[BUDGET_TOKEN_URL_SETTING, r.tokenUrl] as [string, string]] : []),
    ...(r.clientId ? [[BUDGET_CLIENT_ID_SETTING, r.clientId] as [string, string]] : []),
  ];
}

/** What "Find my budget" did, as the step's lines: the page opened, the sign-in, the budget found, what was saved (or why not, and what to do). */
export function discoveryLines(r: PortalDiscoveryReport, saved: boolean): ResultLine[] {
  const out: ResultLine[] = [];
  if (r.opened) out.push({ tone: 'ok', text: `Opened your budget page (${r.link ?? r.origin ?? ''}) for you to sign in.` });
  if (r.signedIn) out.push({ tone: 'ok', text: 'Signed in to the developer portal.' });
  if (r.found && r.budget) {
    const b = r.budget;
    out.push({ tone: 'ok', text: `Budget found: limit ${usd(b.limit)}, consumed ${usd(b.consumed)}, remaining ${usd(b.remaining)}${b.resetAt ? ` (resets ${b.resetAt.slice(0, 10)})` : ''}. The page reads it from ${r.budgetPath ?? '(unknown)'}.` });
  }
  const learned = [
    r.origin ? `address ${r.origin}` : '',
    r.loginPath ? `page ${r.loginPath}` : '',
    r.budgetPath ? `budget endpoint ${r.budgetPath}` : '',
    r.tokenUrl ? `token endpoint ${r.tokenUrl}` : '',
    r.clientId ? `client id ${r.clientId}` : '',
  ].filter(Boolean);
  if (learned.length) out.push(saved ? { tone: r.found ? 'ok' : 'info', text: `Saved: ${learned.join(', ')}. No token is in the settings.` } : { tone: 'warn', text: `Found (not saved: this window cannot save settings): ${learned.join(', ')}.` });
  if (r.signedIn && !r.tokenUrl) out.push({ tone: 'info', text: "The token endpoint was not seen, so the sign-in cannot be renewed in the background: when it ends, the portal page opens again in VS Code's browser for you to sign in." });
  if (!r.found) {
    out.push({
      tone: 'fail',
      text: r.problem ?? 'The budget was not found.',
      next: r.signedIn ? 'Enter the budget endpoint by hand under Details (Budget endpoint: the address that answers budgetLimit, consumedAmount and remainingAmount), then Show what will be saved.' : 'Fix that, then press Find my budget again.',
    });
  }
  return out;
}

/** The saved page link (origin and page), for the "Your budget page link" field. */
export function budgetLinkFrom(origin: string, loginPath: string): string {
  const o = origin.trim().replace(/\/+$/, '');
  if (!o) return '';
  const p = loginPath.trim() || '/';
  return `${o}${p.startsWith('/') ? p : `/${p}`}`;
}

/** The hub's answer after a refresh, in a sentence: the portal now gives "Remaining $x of $y", anything else is why not. */
export function portalReadResult(source: { get(): BudgetSource | undefined; portalProblem(): string | undefined } | undefined): BudgetTestRead {
  if (!source) return { ok: false, text: 'The budget is not available in this window yet. Try again in a moment.' };
  const s = source.get();
  if (s?.kind === 'portal' && !s.stale) return { ok: true, text: `Remaining ${usd(Math.max(0, s.remaining))} of ${usd(s.limit)}${s.resetAt ? ` (resets ${s.resetAt.slice(0, 10)})` : ''}.` };
  return { ok: false, text: source.portalProblem() ?? 'The developer portal gave no budget figures.' };
}

/** The choice a person made before, from the settings: off means no, an address means yes, else the step asks. */
export function budgetChoiceFrom(enabled: unknown, url: unknown): BudgetChoice {
  if (enabled === false) return 'no';
  return typeof url === 'string' && url.trim() ? 'yes' : 'ask';
}
