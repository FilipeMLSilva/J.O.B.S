//
//   view(row)            the small panel in the Focus pane: each status (comments, CI, approvals, branch up to date, conflicts) and the Merge button,
//                        enabled only while every one holds
//   merge(click)         the click. It READS THE PR AGAIN first (a stale panel never merges), checks the head commit is the one the person was looking
//                        at, checks `mergeability` on the fresh data, then merges through the `Gh` wrapper (`gh pr merge`, the repo's method)
//   openDraft / cancelDraft / publish   after a merge: "Move to Done" shows the DRAFTED plain-language note in a text box; Cancel posts nothing;
//                        "Publish and move to Done" posts exactly the text in the box (an edit is kept as it is) and moves the ticket to Done
//
// Merging is not an approval the approval port knows (`autonomy/approvals.ts` refuses it in every mode), not a gate (`jobs_answerGate` cannot answer
// one) and not a tool: a `MergeClick` (github/mergeConsent.ts) is the only thing that lets the guarded runner run it.

import { isMergeClick, type MergeClick } from '../github/mergeConsent.js';
import { resolveMergeMethod, type MergeMethod, type MergeMethodSetting, type RepoMergeMethods } from '../github/gh.js';
import type { MergedOutcome, PrRef } from '../jira/lifecycle.js';
import { mergeability, type MergeCheck } from '../queue/states.js';
import { ticketKeyOfPr } from '../viewers/prActions.js';
import type { PrRow } from '../viewers/types.js';

export type MergePhase = 'idle' | 'checking' | 'merging' | 'merged' | 'drafting' | 'draft' | 'publishing' | 'done';

export interface MergePorts {
  /** The PR read again right now. `undefined`: it is not an open PR any more. */
  fresh(repo: string, number: number): Promise<PrRow | undefined>;
  /** `jobs.github.mergeMethod`. */
  methodSetting(): MergeMethodSetting;
  methods(repo: string): Promise<RepoMergeMethods | undefined>;
  /** `Gh.mergePr` with the click. */
  merge(click: MergeClick, method: MergeMethod): Promise<{ ok: true } | { ok: false; reason: string }>;
  mergeSha(repo: string, number: number): Promise<string | undefined>;
  ticketFacts(key: string): Promise<{ summary: string; acceptance: string[] }>;
  /** The ticket's other pull requests that are still open ("name#31"), as the cockpit's list has them; undefined: the list could not be read. */
  stillOpen?(key: string, except: string): string[] | undefined;
  life: {
    draftDone(pr: PrRef, facts: { summary: string; acceptance: readonly string[] }): Promise<{ text: string; source: 'model' | 'template'; why?: string }>;
    publishDone(key: string, pr: PrRef, mergeSha: string | undefined, comment: string, runId: string, source?: 'model' | 'template'): Promise<MergedOutcome>;
  };
  /** One line per merge and per Done: the trace and the work journal. */
  journal(line: string): void;
  onChange?(): void;
  now?(): number;
}

export interface MergeView {
  id: string;
  checks: MergeCheck[];
  /** True only while every status holds and nothing is running. */
  canMerge: boolean;
  phase: MergePhase;
  headSha: string;
  busy?: string;
  /** A clear error, with the reason gh or the fresh read gave. */
  error?: string;
  /** "Merged ..." once it is. */
  merged?: string;
  /** After a merge: the Move to Done button exists only when the PR names a ticket. */
  moveToDone?: { key: string; /** What the person must know before moving it. */ note?: string };
  /** After a merge with no ticket key in the title or branch: said, and no button. */
  noTicket?: string;
  draft?: { key: string; text: string; source: 'model' | 'template'; why?: string };
  doneMessage?: string;
}

interface Session {
  phase: MergePhase;
  /** The PR as last read fresh (set by the click's re-read). */
  row?: PrRow;
  checks?: MergeCheck[];
  /** What the listing row said when the person clicked: once the listing says something else, the fresh read's checks and error are old news. */
  sig?: string;
  /** The fresh read said no: Merge stays disabled until the listing itself changes (a failed gh merge may be retried). */
  lock?: boolean;
  error?: string;
  mergeSha?: string;
  method?: MergeMethod;
  ticket?: string;
  facts?: { summary: string; acceptance: string[] };
  draft?: { key: string; text: string; source: 'model' | 'template'; why?: string };
  doneMessage?: string;
}

/** The provenance id a Jira write needs: letters, digits, `_ . -` only (a PR id has `/` and `#`). */
const runIdOf = (id: string): string => `merge-${id.replace(/[^A-Za-z0-9_.-]+/g, '-')}`;
const idOf = (repo: string, number: number): string => `${repo}#${number}`;
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Does the panel show for this row at all: it is Mergeable, or it is approved (so the panel can say what is in the way). */
export function mergePanelApplies(row: PrRow): boolean {
  // My own open pull request always shows its Merge panel, each condition and what still blocks it
  return row.state?.id === 'ready-to-merge' || row.review === 'approved' || (row.mine === true && !row.draft);
}

const sigOf = (row: PrRow): string => `${row.headSha}|${JSON.stringify(mergeability(row).checks)}`;

export class MergeControl {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly p: MergePorts) {}

  private changed(): void {
    this.p.onChange?.();
  }

  /** The panel for a row (or, after the merge, for the row it held). `undefined` when there is nothing to show. */
  view(row: PrRow | undefined, id?: string): MergeView | undefined {
    const key = row ? idOf(row.repo, row.number) : id;
    const s = key ? this.sessions.get(key) : undefined;
    const base = row ?? s?.row;
    if (!base || !key) return undefined;
    if (!s && !mergePanelApplies(base)) return undefined;
    if (s && s.sig !== undefined && (s.phase === 'idle') && row && sigOf(row) !== s.sig) {
      delete s.checks;
      delete s.error;
      delete s.sig;
      delete s.lock;
    }
    const live = s?.row && s.phase !== 'idle' && s.phase !== 'checking' ? s.row : (row ?? base);
    const m = mergeability(live);
    const rawKnown = live.mergeStatus !== undefined && live.mergeable !== undefined;
    const checks = s?.checks && (s.phase === 'idle' || s.phase === 'checking') ? s.checks : m.checks;
    const phase = s?.phase ?? 'idle';
    const out: MergeView = {
      id: key,
      checks,
      canMerge: phase === 'idle' && !s?.lock && m.ok && rawKnown && checks.every((c) => c.ok),
      phase,
      headSha: live.headSha,
    };
    if (!s) return out;
    if (s.error) out.error = s.error;
    // A step its own button shows busy has no second line; only drafting, which has no button, says so
    if (phase === 'drafting') out.busy = 'Drafting the note…';
    if (s.mergeSha !== undefined || ['merged', 'drafting', 'draft', 'publishing', 'done'].includes(phase)) {
      out.merged = `Merged${s.method ? ` (${s.method})` : ''}.`;
      if (s.ticket) {
        const open = this.p.stillOpen?.(s.ticket, key);
        const note = open?.length ? `${s.ticket} still has ${open.length === 1 ? 'a pull request' : `${open.length} pull requests`} open: ${open.join(', ')}.` : this.p.stillOpen && !open ? `J.O.B.S could not see whether ${s.ticket} has another pull request open.` : undefined;
        out.moveToDone = { key: s.ticket, ...(note ? { note } : {}) };
      }
      else out.noTicket = 'No ticket key was found in the title or the branch, so there is no ticket to move to Done.';
    }
    if (s.draft && (phase === 'draft' || phase === 'publishing' || phase === 'drafting')) out.draft = s.draft;
    if (s.doneMessage) out.doneMessage = s.doneMessage;
    if (phase === 'done') delete out.moveToDone;
    return out;
  }

  /** What the person pressed Merge on: a click made by the Merge button's handler (and nothing else can make one). */
  async merge(click: MergeClick, listingRow?: PrRow): Promise<{ status: 'merged' | 'refused' | 'failed'; message: string }> {
    if (!isMergeClick(click)) return { status: 'refused', message: 'Merging needs your click on the Merge button.' };
    const id = idOf(click.repo, click.number);
    const existing = this.sessions.get(id);
    if (existing && existing.phase !== 'idle') return { status: 'refused', message: 'That pull request is already being merged or has been merged.' };
    const s: Session = existing ?? { phase: 'idle' };
    this.sessions.set(id, s);
    const fail = (message: string, status: 'refused' | 'failed' = 'refused'): { status: 'refused' | 'failed'; message: string } => {
      s.phase = 'idle';
      s.error = message;
      if (status === 'refused') s.lock = true;
      else delete s.lock;
      this.changed();
      return { status, message };
    };
    s.phase = 'checking';
    if (listingRow) s.sig = sigOf(listingRow);
    delete s.error;
    this.changed();
    // 1. Read the PR again. A stale panel never merges.
    let fresh: PrRow | undefined;
    try {
      fresh = await this.p.fresh(click.repo, click.number);
    } catch (err) {
      return fail(`The pull request could not be read again, so nothing was merged: ${msg(err)}`);
    }
    if (!fresh) return fail('This pull request is no longer open, so nothing was merged.');
    s.row = fresh;
    if (fresh.headSha.toLowerCase() !== click.headSha.toLowerCase()) return fail('New commits were pushed since you opened this panel. Nothing was merged: check the pull request again.');
    if (fresh.mergeStatus === undefined || fresh.mergeable === undefined) return fail('GitHub did not say whether this pull request can be merged, so nothing was merged.');
    const m = mergeability(fresh);
    s.checks = m.checks;
    if (!m.ok) return fail(`It can no longer be merged: ${m.reason}.`);
    // 2. The method: the setting, else what the repository allows.
    const pick = resolveMergeMethod(this.p.methodSetting(), await this.p.methods(click.repo).catch(() => undefined));
    if ('error' in pick) return fail(pick.error);
    // 3. The merge.
    s.phase = 'merging';
    s.method = pick.method;
    this.changed();
    const out = await this.p.merge(click, pick.method);
    if (!out.ok) {
      delete s.method;
      return fail(`GitHub did not merge it: ${out.reason}`, 'failed');
    }
    s.phase = 'merged';
    s.mergeSha = (await this.p.mergeSha(click.repo, click.number).catch(() => undefined)) ?? undefined;
    if (s.mergeSha === undefined) delete s.mergeSha;
    const key = ticketKeyOfPr(fresh.title, fresh.headRef);
    if (key) s.ticket = key;
    this.p.journal(`[jobs-merge] ${id} merged on the person's click (${pick.method})${key ? `; ticket ${key}` : '; no ticket key'}`);
    this.changed();
    return { status: 'merged', message: `Merged (${pick.method}).` };
  }

  private ref(s: Session & { row: PrRow }): PrRef {
    return { repo: s.row.repo, number: s.row.number, ...(s.row.url ? { url: s.row.url } : {}), title: s.row.title };
  }

  /** "Move to Done": draft the note and SHOW it. Nothing is posted. */
  async openDraft(id: string): Promise<{ status: 'draft' | 'refused'; message: string }> {
    const s = this.sessions.get(id);
    if (!s || !s.row || s.phase !== 'merged' || !s.ticket) return { status: 'refused', message: 'There is no merged pull request with a ticket to move.' };
    s.phase = 'drafting';
    delete s.error;
    this.changed();
    try {
      const row = s.row;
      s.facts ??= await this.p.ticketFacts(s.ticket).catch(() => ({ summary: row.title, acceptance: [] as string[] }));
      const d = await this.p.life.draftDone(this.ref({ ...s, row }), s.facts);
      s.draft = { key: s.ticket, text: d.text, source: d.source, ...(d.why ? { why: d.why } : {}) };
      s.phase = 'draft';
    } catch (err) {
      s.phase = 'merged';
      s.error = `The note could not be drafted: ${msg(err)}`;
    }
    this.changed();
    return s.phase === 'draft' ? { status: 'draft', message: 'The note is ready to read. Nothing is posted until you press Publish.' } : { status: 'refused', message: s.error ?? '' };
  }

  /** Cancel: nothing is posted and the ticket is not touched. */
  cancelDraft(id: string): void {
    const s = this.sessions.get(id);
    if (!s || (s.phase !== 'draft' && s.phase !== 'drafting')) return;
    s.phase = 'merged';
    delete s.draft;
    this.p.journal(`[jobs-merge] ${id}: Move to Done cancelled; nothing was posted`);
    this.changed();
  }

  /** "Publish and move to Done": posts EXACTLY `text` (the draft, or the person's edit as it stands) and moves the ticket. */
  async publish(id: string, text: string): Promise<{ status: 'done' | 'failed' | 'refused'; message: string }> {
    const s = this.sessions.get(id);
    if (!s || !s.row || s.phase !== 'draft' || !s.draft) return { status: 'refused', message: 'There is no drafted note waiting for you.' };
    const note = text.trim();
    if (!note) return { status: 'refused', message: 'The note is empty. Write a sentence or Cancel.' };
    s.phase = 'publishing';
    s.draft = { ...s.draft, text: note };
    delete s.error;
    this.changed();
    const out = await this.p.life.publishDone(s.draft.key, this.ref({ ...s, row: s.row }), s.mergeSha, note, runIdOf(id), s.draft.source).catch((err: unknown) => ({ status: 'error' as const, message: msg(err) }));
    if (out.status === 'done' || out.status === 'already') {
      s.phase = 'done';
      delete s.draft;
      s.doneMessage = out.status === 'done' ? `${s.ticket} was moved to Done with your note.` : `${s.ticket} already has this note.`;
      this.p.journal(`[jobs-merge] ${id}: ${s.ticket} moved to Done with the approved note (${note.length} characters)`);
    } else {
      s.phase = 'draft';
      s.error = out.status === 'error' ? out.message : 'The ticket was not moved.';
    }
    this.changed();
    return s.phase === 'done' ? { status: 'done', message: s.doneMessage ?? '' } : { status: 'failed', message: s.error ?? '' };
  }

  /** Forget a finished session (the panel moved on). */
  clear(id: string): void {
    const s = this.sessions.get(id);
    if (s && (s.phase === 'done' || s.phase === 'idle')) this.sessions.delete(id);
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }
}
