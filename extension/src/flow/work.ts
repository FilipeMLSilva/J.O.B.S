// The work a flow asks for, done by the functions behind the cockpit's buttons, and how it stands. A flow begins a development, a review, a refinement or a
// repair, and then only looks: the work has its own row, its own questions and its own stops, and one that waits for the person just has not ended yet.
// `vscode`-free.

import { isBasic } from '../flows/lines.js';
import type { WorkAbout, WorkKind, WorkPort } from '../flows/act.js';
import type { QueueItem } from '../queue/states.js';
import { REVIEW_TAKES_MS, reviewMove, type Move } from './core.js';
import type { Carried } from './keeper.js';

/** What the record of the work says (cockpit/ledger.ts). */
export interface WorkSeen {
  status: 'running' | 'waiting' | 'done' | 'failed';
  startedAt: number;
  updatedAt: number;
  why?: string;
}
export interface WorkPorts {
  item(about: WorkAbout): QueueItem | undefined;
  /** Nobody has this ticket: it becomes the person's first. */
  free(ticket: string): boolean;
  carry(m: Move): Promise<Carried>;
  /** A review or an answer to one was begun: it counts as a round of that pull request. */
  round?(m: Move): Promise<void>;
  seen(kind: WorkKind, about: WorkAbout): WorkSeen | undefined;
  /** Which flow's recipe the work of this ticket or pull request follows; undefined: the basic one. */
  assign(subject: string, flow: string | undefined): Promise<void>;
  /** When the ticket's pull request was merged, if it was. */
  mergedAt(ticket: string): number | undefined;
  /** Is a pull request of this ticket open? Undefined: GitHub was not read a short while ago. */
  open(ticket: string): boolean | undefined;
  credits(ticket: string, since: number): number | undefined;
  now(): number;
}

/** A start reads the ticket and opens its chat; after this long with no sign of it, it came to nothing. */
const SIGN_MS = 10 * 60_000;
/** GitHub lists a new pull request a while after it is opened. */
const LISTED_MS = 15 * 60_000;
/** The plan of an answer ends its own record, and the chat that carries it out opens the next. */
const HANDS_OVER_MS = 60_000;
/** The clocks of a record and of a run are written one after the other. */
const SLACK_MS = 5_000;

export function workPort(p: WorkPorts): WorkPort {
  const subject = (kind: WorkKind, a: WorkAbout): string | undefined => (kind === 'dev' || kind === 'refine' ? a.ticket?.toUpperCase() : a.pr);
  return {
    async begin(kind, about, recipe) {
      const s = subject(kind, about);
      if (!s) return { ok: false, why: `it names no ${kind === 'dev' || kind === 'refine' ? 'ticket' : 'pull request'}` };
      if (p.seen(kind, about)?.status === 'running') return { ok: true };
      const it = p.item(about);
      if (!it) return { ok: false, why: `${s} is not in the queue` };
      const mark = `${it.ref.repo}#${it.ref.number}`;
      const move: Move =
        kind === 'dev' ? { do: 'start', key: s, itemId: it.id, ...(p.free(s) ? { free: true } : {}) } : kind === 'refine' ? { do: 'refine', key: s, itemId: it.id, mark: 'refine' } : kind === 'review' ? reviewMove(it) : { do: kind, key: (about.ticket ?? s).toUpperCase(), itemId: it.id, mark };
      const own = recipe && !isBasic(recipe.flow) ? recipe.flow : undefined;
      // said before it starts: the run reads its recipe in its first second
      if (kind === 'dev' || kind === 'review') await p.assign(s, own);
      const out = await p.carry(move);
      if (!out.ok && own && (kind === 'dev' || kind === 'review')) await p.assign(s, undefined);
      if (out.ok && (kind === 'review' || kind === 'address')) await p.round?.(move);
      return out.ok ? { ok: true } : { ok: false, why: out.why ?? 'it did not say why' };
    },

    async stands(kind, about, since, recipe) {
      const s = subject(kind, about);
      if (!s) return 'gone';
      const now = p.now();
      const r = p.seen(kind, about);
      const mine = r && r.updatedAt >= since - SLACK_MS ? r : undefined;
      if (kind === 'review') {
        // the record says the agent ended; the verdict is on the pull request when its row says so
        const it = p.item(about);
        if (mine?.status === 'running') return undefined;
        if (it && it.stateId !== 'needs-review' && it.stateId !== 're-review') return { over: 'done' };
        if (!it && mine?.status === 'done') return { over: 'done' };
        return now - since > REVIEW_TAKES_MS ? 'gone' : undefined;
      }
      if (!mine) return now - since > SIGN_MS ? 'gone' : undefined;
      if (mine.status === 'failed' && kind !== 'dev') return { over: 'failed', ...(mine.why ? { why: mine.why } : {}) };
      if (mine.status !== 'done') return undefined;
      if (kind === 'address' && now - mine.updatedAt < HANDS_OVER_MS) return undefined;
      if (kind !== 'dev') return { over: 'done' };
      const credits = p.credits(s, since);
      const spent = credits ? { credits } : {};
      if (recipe?.until || !recipe?.toMerge) return { over: 'done', ...spent };
      const merged = p.mergedAt(s);
      if (merged !== undefined && merged >= since) return { over: 'done', why: 'Merged.', ...spent };
      // merged or closed somewhere else: nothing of it is open any more
      if (now - mine.updatedAt > LISTED_MS && p.open(s) === false) return { over: 'done', why: 'Its pull request is not open any more.', ...spent };
      return undefined;
    },
  };
}
