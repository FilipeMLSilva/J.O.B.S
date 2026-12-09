// Hardline 3: never close or duplicate work in flight. `inFlightReason` says, in one plain sentence, why a ticket must not be closed: In Progress, In Review, a branch
// with commits, an open pull request, an active J.O.B.S run. `makeCloseGuard` is the port the Board's menu asks when it opens AND the `closeTicket` action asks AGAIN, fresh, right
// before the write. Everything it reads is read-only (Jira's status, the branches and pull requests Dev mode already knows how to find, the work ledger). A lookup that cannot be
// answered blocks (an unknown is not a yes); a lookup that is not wired in this window is skipped, and says so in the answer. `vscode`-free.

import type { JiraPort } from '../../jira/types.js';
import type { PoCloseGuardPort } from '../actions/types.js';

export interface BranchFact {
  repo?: string;
  branch: string;
  ahead: number;
}

export interface PrFact {
  number: number;
  repo?: string;
}

export interface CloseFacts {
  status: string;
  branches: readonly BranchFact[];
  openPrs: readonly PrFact[];
  /** A J.O.B.S run that is working on the ticket right now (its name). */
  activeRun?: string;
}

const list = (a: readonly string[]): string => (a.length <= 1 ? (a[0] ?? '') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);

/** Why the ticket's work is in flight, or undefined when nothing says so. One sentence: the same reason is shown under Close as done and Close as duplicate. */
export function inFlightReason(f: CloseFacts): string | undefined {
  const why: string[] = [];
  const status = f.status.trim();
  if (/^in progress\b/i.test(status)) why.push('it is In Progress');
  else if (/^in review\b|^code review\b/i.test(status)) why.push('it is In Review');
  const withCommits = f.branches.filter((b) => b.ahead > 0);
  if (withCommits.length) why.push(`it has ${withCommits.length === 1 ? 'a branch' : 'branches'} with commits (${list(withCommits.slice(0, 3).map((b) => b.branch))}${withCommits.length > 3 ? ' and more' : ''})`);
  if (f.openPrs.length) why.push(`it has ${f.openPrs.length === 1 ? 'an open pull request' : 'open pull requests'} (${list(f.openPrs.slice(0, 3).map((p) => `#${p.number}`))})`);
  if (f.activeRun) why.push(`a J.O.B.S run is working on it (${f.activeRun})`);
  if (why.length === 0) return undefined;
  const s = why.join(', and ');
  return `Work is in flight: ${s}. It cannot be closed while someone is on it.`;
}

export interface CloseGuardDeps {
  jira: Pick<JiraPort, 'issue'>;
  /** Branches that name the ticket, with the commits they are ahead of their default branch (Dev mode's `BranchScanner`). Absent: not checked. */
  branches?(key: string): Promise<readonly BranchFact[]>;
  /** Open pull requests that name the ticket (Dev mode's `gh` search). Absent: not checked. */
  prs?(key: string): Promise<readonly PrFact[]>;
  /** The active J.O.B.S run on the ticket, from the work ledger. */
  run?(key: string): string | undefined;
}

const KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d{1,9}$/;

export function makeCloseGuard(d: CloseGuardDeps): PoCloseGuardPort {
  return {
    async check(key) {
      if (!KEY_RE.test(key)) return { ok: false, why: `${key} is a draft, not a Jira ticket: there is nothing to close.` };
      let status = '';
      try {
        const raw = await d.jira.issue(key, ['status']);
        const f = (raw.fields ?? {}) as Record<string, unknown>;
        status = String((f.status as { name?: unknown } | undefined)?.name ?? '');
      } catch (err) {
        return { ok: false, why: `Jira could not be asked about ${key} (${err instanceof Error ? err.message : String(err)}), so it is not closed.` };
      }
      let branches: readonly BranchFact[] = [];
      let prs: readonly PrFact[] = [];
      try {
        if (d.branches) branches = await d.branches(key);
      } catch (err) {
        return { ok: false, why: `The branches of ${key} could not be checked (${err instanceof Error ? err.message : String(err)}), so it is not closed.` };
      }
      try {
        if (d.prs) prs = await d.prs(key);
      } catch (err) {
        return { ok: false, why: `The pull requests of ${key} could not be checked (${err instanceof Error ? err.message : String(err)}), so it is not closed.` };
      }
      const run = d.run?.(key);
      const why = inFlightReason({ status, branches, openPrs: prs, ...(run ? { activeRun: run } : {}) });
      return why ? { ok: false, why, started: true } : { ok: true };
    },
  };
}
