// A merge or an approval J.O.B.S did not make. This is DETECTION, not prevention: with the terminal open under Allow all, `gh pr merge` or
// `gh pr review --approve` from a terminal cannot be fully blocked (the deny rules of M5 are defence in depth). What J.O.B.S can do is notice. Its own merges
// (the person's click on Merge, github/mergeConsent.ts) and its own approvals (a review post with the verdict Approve) are written to a small action log;
// a `merged` or `approved` event of the feed (inbox/) with no matching record is raised under Needs you. Which events count:
//   - `merged` on a pull request of MINE (a teammate merging theirs is not this detector's business; the feed does not say who merged);
//   - `approved` BY the signed-in person's own account (a teammate approving my PR is normal).
// The person's own click in the GitHub web page looks the same: the item says so and is easy to dismiss. `vscode`-free.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type PrActionKind = 'merge' | 'approve';

export interface PrActionRecord {
  kind: PrActionKind;
  /** `owner/name`, lower case. */
  repo: string;
  number: number;
  at: number;
}

/** Where the records live between windows: J.O.B.S storage, one JSON line per action. */
export interface PrActionSink {
  load(): PrActionRecord[];
  append(r: PrActionRecord): void;
}

/** `[host/]owner/name` as the feed and `gh --repo` spell it, to the `owner/name` every comparison uses. */
export function normalizeRepo(repo: string): string {
  const parts = repo.trim().toLowerCase().split('/').filter(Boolean);
  return parts.slice(-2).join('/');
}

export class PrActionLog {
  private readonly records: PrActionRecord[];
  constructor(private readonly sink?: PrActionSink) {
    this.records = sink ? [...sink.load()] : [];
  }

  record(kind: PrActionKind, repo: string, number: number, at = Date.now()): void {
    const r: PrActionRecord = { kind, repo: normalizeRepo(repo), number, at };
    this.records.push(r);
    while (this.records.length > 2000) this.records.shift();
    try {
      this.sink?.append(r);
    } catch {
      /* the in-memory record stands; a write that fails must never fail the merge or the post it follows */
    }
  }

  has(kind: PrActionKind, repo: string, number: number): boolean {
    const want = normalizeRepo(repo);
    return this.records.some((r) => r.kind === kind && r.number === number && r.repo === want);
  }
}

/** The sink on a file in J.O.B.S storage: one JSON line per action; a damaged line is skipped, a missing file is empty. */
export function fileActionSink(path: string): PrActionSink {
  return {
    load() {
      try {
        if (!existsSync(path)) return [];
        return readFileSync(path, 'utf8')
          .split(/\r?\n/)
          .flatMap((l) => {
            try {
              const r = JSON.parse(l) as PrActionRecord;
              return (r.kind === 'merge' || r.kind === 'approve') && typeof r.repo === 'string' && Number.isInteger(r.number) ? [r] : [];
            } catch {
              return [];
            }
          });
      } catch {
        return [];
      }
    },
    append(r) {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${JSON.stringify(r)}\n`, 'utf8');
    },
  };
}

let current: PrActionLog | undefined;
/** The window's log, installed once at start-up (extension.ts). Tests swap or clear it. */
export function setPrActionLog(log: PrActionLog | undefined): void {
  current = log;
}
/** Called after J.O.B.S merged a pull request or posted an approval. Never throws; with no log installed it does nothing. */
export function recordPrAction(kind: PrActionKind, repo: string, number: number): void {
  try {
    current?.record(kind, repo, number);
  } catch {
    /* see PrActionLog.record */
  }
}
export const prActionLog = (): PrActionLog | undefined => current;

export const OUTSIDE_TITLE = 'Merged/approved outside J.O.B.S';
export const OUTSIDE_NOTE = 'This is detection, not prevention: under Allow all, `gh pr merge` from a terminal cannot be fully blocked. If this was you in the GitHub page, dismiss it; if an agent did it, look at its chat.';

export interface Outside {
  kind: 'merged' | 'approved';
  repo: string;
  number: number;
  title: string;
  url: string;
  /** `host/owner/name#number`, the feed's key. */
  key: string;
}

/** The slice of a feed event used here (`inbox/feedTypes.ts FeedEvent`). */
export interface OutsideEvent {
  kind: 'pr' | 'ticket';
  item: string;
  type: string;
  actor: string | null;
}
/** The slice of a feed pull request used here (`PrSnap`). */
export interface OutsidePr {
  key: string;
  repo: string;
  number: number;
  mine: boolean;
  title: string;
  url: string;
}

/**
 * The events that show a merge or an approval J.O.B.S has no record of. `viewer`: the signed-in login (without it no approval can be attributed to the person).
 * `raised`: the keys already raised in this window, so one pull request is one item.
 */
export function outsideActions(events: readonly OutsideEvent[], prs: readonly OutsidePr[], log: PrActionLog, viewer?: string, raised: Set<string> = new Set()): Outside[] {
  const out: Outside[] = [];
  for (const e of events) {
    if (e.kind !== 'pr' || (e.type !== 'merged' && e.type !== 'approved')) continue;
    const p = prs.find((x) => x.key === e.item);
    if (!p) continue;
    const merged = e.type === 'merged';
    if (merged ? !p.mine || log.has('merge', p.repo, p.number) : !(viewer && e.actor && e.actor.toLowerCase() === viewer.toLowerCase()) || log.has('approve', p.repo, p.number)) continue;
    const id = `${e.type}|${p.key}`;
    if (raised.has(id)) continue;
    raised.add(id);
    out.push({ kind: merged ? 'merged' : 'approved', repo: normalizeRepo(p.repo), number: p.number, title: p.title, url: p.url, key: p.key });
  }
  return out;
}

/** One line for the Needs you item and the bell. */
export function describeOutside(o: Outside): string {
  return `${o.repo}#${o.number} ("${o.title.slice(0, 80)}") was ${o.kind === 'merged' ? 'merged' : 'approved by your account'} outside J.O.B.S: J.O.B.S has no record of doing it. ${OUTSIDE_NOTE}`;
}
