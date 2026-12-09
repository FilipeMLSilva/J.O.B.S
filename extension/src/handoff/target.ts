// Item 12: the argument of `jobs.openHandoff` as a target (a handoff id, a role and a key, or a pull request). Pure, so it is
// tested without VS Code; `register.ts` is the `vscode` side. `vscode`-free.

import { HANDOFF_ROLES, type HandoffRole } from '../context/types.js';
import { prKey } from './chat.js';

const ROLE_WORDS: Record<string, HandoffRole> = { review: 'reviewer', reviewer: 'reviewer', dev: 'dev-writer', 'dev-writer': 'dev-writer', po: 'po-refiner', 'po-refiner': 'po-refiner', check: 'checker', checker: 'checker', docs: 'docs' };

export interface Target {
  role: HandoffRole;
  key: string;
  id?: string;
  goal?: string;
  modelSelector?: unknown;
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** The argument as a target, or a string that says what is missing. */
export function targetOf(arg: unknown, known: (id: string) => { role: HandoffRole; ticket: string; goal?: string } | undefined, byGoal?: (goal: string) => { ticket: string } | undefined): Target | string | undefined {
  if (arg === undefined || arg === null) return undefined;
  const o = typeof arg === 'string' ? { id: arg } : isObj(arg) ? arg : undefined;
  if (!o) return 'jobs.openHandoff takes a handoff id, or a role and a key.';
  const modelSelector = o.modelSelector;
  const extra = modelSelector ? { modelSelector } : {};
  const id = str(o.id);
  if (id) {
    const h = known(id);
    if (!h) return `No handoff ${id} is known in this window.`;
    return { role: h.role, key: h.ticket, id, ...(h.goal ? { goal: h.goal } : {}), ...extra };
  }
  const repo = str(o.repo);
  const number = typeof o.number === 'number' && Number.isInteger(o.number) ? o.number : undefined;
  // A pull request: the Jira key when the caller knows it, else the key an earlier review of the same pull request was filed under, else PR-<number>.
  if (repo && number) return { role: 'reviewer', key: str(o.key) ?? byGoal?.(`${repo}#${number}`)?.ticket ?? prKey(number), goal: `${repo}#${number}`, ...extra };
  const role = ROLE_WORDS[(str(o.role) ?? '').toLowerCase()];
  const key = str(o.key);
  if (role && key) return { role, key, ...(str(o.goal) ? { goal: str(o.goal)! } : {}), ...extra };
  return `jobs.openHandoff needs a handoff id, or a role (${HANDOFF_ROLES.join(', ')}) and a key.`;
}
