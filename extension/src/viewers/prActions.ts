// The PRs Viewer's actions, vscode-free: list every open PR, Status (read-only, live), Review (the existing review draft)
// and Re-check (a re-review after comments were addressed). Review and Re-check each make a DRAFT and hold it; only an
// approval from the approval port posts it, as a plain comment review, and only through `ReviewEngine.postApproved` (the
// drafter records the approval in the decision ledger; the engine owns the one post site). Nothing here merges, approves
// or requests changes.
//
// Every action reports milestones (fetched, diff read, drafted, waiting for approval, posted), writes a trace line for
// every write, and on a failed write asks for a sanitised breakage report.

import type { PrSnap } from '../inbox/feedTypes.js';
import type { ReviewResult } from '../review/engine.js';
import { TICKET_KEY_RE } from '../live/ticketSource.js';
import type { ViewerApprovals, WriteKind } from './approvals.js';
import { prKey } from '../handoff/chat.js';
import { shortPrList, siblingPrs, unifiedGoal, type PrCandidate } from '../review/siblings.js';
import { MilestoneTrack } from './milestones.js';
import type { ReviewVerdict } from '../review/ghReview.js';
import { classifyPr, hasNewCommitsSinceMe } from '../queue/states.js';
import { parseRepoRef } from '../repoRef.js';
import { applyFilter, type PrFacts } from './prModel.js';
import { targetOf, type PrSource, type RepoTarget } from './prSource.js';
import type { ReviewDrafter } from './reviewDrafter.js';
import { MemoryReReviewIgnores, type ReReviewIgnores, type SeenStore } from './seenStore.js';
import type { Milestone, PrFilter, PrGroup, PrListing, PrStatus, RecheckDraft, ViewerAction } from './types.js';
import { keysInText } from '../live/knownProjects.js';
import { implicitTicket } from '../review/implicitCriteria.js';
import { prOwnership, type PrOwnership } from '../review/prSession.js';
import { recordPrAction } from '../github/outsideActions.js';

/** The Re-check port (recheck.ts): reads the earlier review comments and the new commits, asks the model once, returns verdicts. */
export interface Rechecker {
  run(target: { repo: RepoTarget; number: number }, hooks: { onFetched(): void; onDiff(): void }): Promise<RecheckResult>;
}

export type RecheckResult = { kind: 'draft'; draft: RecheckDraft } | { kind: 'nothing'; message: string } | { kind: 'refused'; reason: string } | { kind: 'error'; message: string };

export interface PendingPost {
  kind: Extract<WriteKind, 'review-post' | 'recheck-post'>;
  repo: string;
  number: number;
  key: string;
  body: string;
  /** The sidecar's decision for this draft: the approval is recorded on it and the review engine posts from it. */
  decisionId: string;
  draftedAt: number;
  /** Present for a Re-check. */
  recheck?: RecheckDraft;
  /** J.O.B.S's verdict on the draft and why (from the criteria it checked, the comments it re-checked, or the review chat). */
  proposed?: ProposedVerdict;
}

export type PostVerdict = Exclude<ReviewVerdict, 'comment'>;

export interface ProposedVerdict {
  verdict: PostVerdict;
  why: string;
}

const VERDICT_WORD: Readonly<Record<PostVerdict, string>> = { approve: 'Approve', 'request-changes': 'Request changes' };

/** J.O.B.S approves only when every criterion it checked is met; anything not met or unclear asks for changes. */
export function verdictFromCriteria(c: { met: number; unmet: number; unclear: number } | undefined): ProposedVerdict | undefined {
  if (!c || c.met + c.unmet + c.unclear === 0) return undefined;
  const total = c.met + c.unmet + c.unclear;
  if (c.unmet === 0 && c.unclear === 0) return { verdict: 'approve', why: `all ${total} criteria are met` };
  const parts = [c.unmet ? `${c.unmet} of ${total} criteria not met` : '', c.unclear ? `${c.unclear} unclear from the diff` : ''].filter(Boolean);
  return { verdict: 'request-changes', why: parts.join(', ') };
}

/** a Re-check approves only when every earlier comment is addressed. */
export function verdictFromRecheck(items: readonly { verdict: string }[]): ProposedVerdict | undefined {
  if (!items.length) return undefined;
  const not = items.filter((i) => i.verdict === 'not').length;
  const partly = items.filter((i) => i.verdict === 'partly').length;
  if (not === 0 && partly === 0) return { verdict: 'approve', why: `all ${items.length} earlier comments are addressed` };
  return { verdict: 'request-changes', why: [not ? `${not} comment${not === 1 ? '' : 's'} not addressed` : '', partly ? `${partly} partly` : ''].filter(Boolean).join(', ') };
}

export type DraftOutcome =
  | { status: 'draft_ready'; draftReady: true; body: string; recheck?: RecheckDraft }
  | { status: 'posted'; posted: true; body: string; verdict?: PostVerdict; recheck?: RecheckDraft }
  | { status: 'declined'; draftReady: true; body: string }
  | { status: 'nothing_drafted' | 'refused' | 'error'; message: string };

export interface PrActionsDeps {
  source: PrSource;
  /** The configured repos, read per call (`jobs.repo`, `jobs.routing.repos`). */
  targets: () => RepoTarget[];
  drafter: ReviewDrafter;
  recheck?: Rechecker;
  approvals: ViewerApprovals;
  seen: SeenStore;
  /** the re-reviews you ignored (PR key to the head commit you let through). Default: in memory. */
  ignores?: ReReviewIgnores;
  /** The Inbox feed's tracked PRs, so they are not read twice. */
  feed?: () => readonly PrSnap[];
  trace: (line: string) => void;
  /** A sanitised breakage report for a failed write; resolves to its path. a failed post adds its message and decision id (sanitised by the sidecar). */
  breakage?: (action: string, stage: string, extra?: { detail?: string; decisionId?: string }) => Promise<string | undefined>;
  onMilestones?: (key: string, action: ViewerAction, milestones: readonly Milestone[]) => void;
  /**
   * C3: a ticket that spans several repositories is reviewed as ONE. `search` is `gh search prs <KEY> --state open` on each signed-in host (a
   * failure is an empty answer: the listing alone then decides); `open` opens the one `Review - <KEY>` chat with every PR in its handoff.
   */
  unified?: {
    search?: (key: string) => Promise<PrCandidate[]>;
    open: (key: string, prs: PrCandidate[]) => Promise<void>;
    /** The in-depth review of the ticket, run in the BACKGROUND (review/deepReview.ts): no chat opens. Absent: `open`. */
    background?: (key: string, prs: PrCandidate[]) => Promise<{ message: string }>;
  };
  /** A review or a re-check was posted on a PR (every post path ends in `approveAndPost`): the host clears the agent rows that stood for it. */
  onPosted?: (p: { kind: PendingPost['kind']; repo: string; number: number; key?: string }) => void;
  now?: () => number;
}

/** `[ABC-123] title`, `ABC-123 title`, or a `feature/ABC-123-slug` head ref. TASK-0000 is not a ticket. */
export function ticketKeyOfPr(title: string, headRef: string): string | undefined {
  for (const text of [title, headRef]) {
    for (const key of keysInText(text)) if (TICKET_KEY_RE.test(key)) return key;
  }
  return undefined;
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class PrActions {
  private readonly pending = new Map<string, PendingPost>();
  private readonly tracks = new Map<string, Milestone[]>();
  private lastListing: PrListing | undefined;
  private lastFacts = new Map<string, PrFacts>();
  private readonly now: () => number;

  constructor(private readonly deps: PrActionsDeps) {
    this.now = deps.now ?? Date.now;
  }

  private target(repo: string): RepoTarget {
    const t = targetOf(repo);
    if (!t) throw new Error(`'${repo}' is not a repository reference like owner/name`);
    return t;
  }

  private keyOf(t: RepoTarget, number: number): string {
    return `${t.host}/${t.slug}#${number}`;
  }

  private track(t: RepoTarget, number: number, action: ViewerAction): MilestoneTrack {
    const key = this.keyOf(t, number);
    return new MilestoneTrack(action, (a, m) => {
      this.tracks.set(`${key}|${a}`, [...m]);
      this.deps.onMilestones?.(key, a, m);
    });
  }

  /** The latest milestones of an action on a PR, for the detail pane. */
  milestonesOf(repo: string, number: number, action: ViewerAction): readonly Milestone[] | undefined {
    const t = targetOf(repo);
    return t ? this.tracks.get(`${this.keyOf(t, number)}|${action}`) : undefined;
  }

  pendingPost(repo: string, number: number): PendingPost | undefined {
    const t = targetOf(repo);
    return t ? this.pending.get(this.keyOf(t, number)) : undefined;
  }

  // ---------------------------------------------------------------------------------------------- list and status

  private listInflight: Promise<PrListing> | undefined;
  private readonly progress = new Set<() => void>();

  /**
   * Every open PR of every configured repo. One read; the Inbox feed's snapshots stand in for what it already has.
   * FX5: a call made while a listing is already being read JOINS it instead of starting a second read (a page open, a focus
   * refresh and a ticket card all asked in the field), and `onProgress` is called as each repo arrives so the page fills in
   * repo by repo. The groups of repos not yet read are the ones we had before.
   */
  list(onProgress?: () => void): Promise<PrListing> {
    if (onProgress) this.progress.add(onProgress);
    if (this.listInflight) {
      return this.listInflight;
    }
    const run = this.readAll().finally(() => {
      this.listInflight = undefined;
      this.progress.clear();
    });
    this.listInflight = run;
    return run;
  }

  private async readAll(): Promise<PrListing> {
    const seen = this.deps.seen.load();
    const targets = this.deps.targets();
    const before = this.lastListing;
    // A repo that could not be read keeps the rows we had for it (with the error beside them): one failing repo never empties the page.
    const keep = (g: PrGroup): PrGroup => {
      if (!g.error || g.rows.length > 0) return g;
      const old = before?.groups.find((o) => o.repo === g.repo);
      return old && old.rows.length > 0 ? { ...g, rows: old.rows } : g;
    };
    const done = new Map<number, PrGroup>();
    const { listing, facts } = await this.deps.source.list(targets, {
      ...(this.deps.feed ? { feed: this.deps.feed() } : {}),
      seen,
      onGroup: (g, index) => {
        done.set(index, keep(g));
        if (this.progress.size === 0) return;
        const groups = targets.flatMap((t, i): PrGroup[] => {
          const fresh = done.get(i);
          if (fresh) return [fresh];
          const old = before?.groups.find((o) => o.repo === t.repoArg);
          return old ? [old] : [];
        });
        this.lastListing = { me: before?.me ?? '', fetchedAt: before?.fetchedAt ?? Date.now(), groups };
        for (const notify of this.progress) notify();
      },
    });
    const groups = listing.groups.map(keep);
    this.lastListing = this.withIgnores({ ...listing, groups }, true);
    this.lastFacts = facts;
    return this.lastListing;
  }

  /** Puts a listing read earlier (the disk cache) on screen before the first fetch. Does nothing once a listing exists. */
  restore(listing: PrListing): void {
    this.lastListing ??= this.withIgnores(listing, false);
  }

  private get ignores(): ReReviewIgnores {
    return (this.fallbackIgnores ??= this.deps.ignores ?? new MemoryReReviewIgnores());
  }
  private fallbackIgnores: ReReviewIgnores | undefined;

  /**
   * the rows whose re-review you ignored at their current head commit, and whose approval from you still stands, are not
   * Re-review. A new push (another head) or a dismissed approval brings the Re-review back; `prune` forgets the entries a fresh listing
   * shows are stale.
   */
  private withIgnores(listing: PrListing, prune: boolean): PrListing {
    const map = this.ignores.load();
    if (Object.keys(map).length === 0) return listing;
    let stale = false;
    const now = this.now();
    const groups = listing.groups.map((g) => ({
      ...g,
      rows: g.rows.map((r) => {
        const sha = map[r.key];
        if (sha === undefined) return r;
        if (sha !== r.headSha || !r.myApproved) {
          if (prune && !g.error) {
            delete map[r.key];
            stale = true;
          }
          return r.reReviewIgnored ? { ...r, reReviewIgnored: false, state: classifyPr({ ...r, reReviewIgnored: false }, { now, me: listing.me }) } : r;
        }
        const row = { ...r, reReviewIgnored: true };
        return { ...row, state: classifyPr(row, { now, me: listing.me }) };
      }),
    }));
    if (stale) this.ignores.save(map);
    return { ...listing, groups };
  }

  /**
   * "Ignore re-review": a PR you approved got new commits and your approval still stands on GitHub. It is kept as approved here
   * (Reviewed, or Ready to merge) until the next push. Nothing is written to GitHub. A dismissed approval needs a real re-review.
   */
  ignoreReReview(repo: string, number: number): { ok: boolean; message: string } {
    const t = this.target(repo);
    const key = this.keyOf(t, number);
    const row = this.lastListing?.groups.flatMap((g) => g.rows).find((r) => r.key === key);
    if (!row || !this.lastListing) return { ok: false, message: `${key} is not in the listing yet. Refresh and try again.` };
    if (!row.myApproved) return { ok: false, message: `Your approval of ${key} no longer stands on GitHub (it was dismissed or changes were requested since). It needs a real re-review.` };
    if (!hasNewCommitsSinceMe(row)) return { ok: false, message: `${key} has no new commits since your review: nothing to ignore.` };
    const map = this.ignores.load();
    map[key] = row.headSha;
    this.ignores.save(map);
    this.lastListing = this.withIgnores(this.lastListing, false);
    return { ok: true, message: `Kept ${key} as approved: the new commits are let through. The next push brings the re-review back.` };
  }

  get listing(): PrListing | undefined {
    return this.lastListing;
  }

  filtered(filter: PrFilter): PrListing | undefined {
    return this.lastListing ? { ...this.lastListing, groups: applyFilter(this.lastListing.groups, filter) } : undefined;
  }

  /** You opened (focused) this PR: what is on it now is what you have seen. */
  markSeen(repo: string, number: number): void {
    const t = this.target(repo);
    const key = this.keyOf(t, number);
    const row = this.lastListing?.groups.flatMap((g) => g.rows).find((r) => r.key === key);
    const facts = this.lastFacts.get(key);
    if (!row || !facts) return;
    const map = this.deps.seen.load();
    map[key] = this.deps.source.seenFor(facts, row);
    this.deps.seen.save(map);
  }

  async status(repo: string, number: number): Promise<PrStatus> {
    const t = this.target(repo);
    const track = this.track(t, number, 'status');
    track.running('fetched');
    try {
      const status = await this.deps.source.status(t, number);
      track.done('fetched');
      track.done('checked', `${status.ci} CI, ${status.blockers.length} blocker${status.blockers.length === 1 ? '' : 's'}`);
      return status;
    } catch (err) {
      track.failed('fetched', msg(err));
      throw err;
    }
  }

  // ---------------------------------------------------------------------------------------------- review

  /** Review: the existing draft, held for approval. Posts nothing. */
  async draftReview(repo: string, number: number): Promise<DraftOutcome> {
    const t = this.target(repo);
    const track = this.track(t, number, 'review');
    track.running('fetched');
    let pull: Awaited<ReturnType<PrSource['pull']>>;
    try {
      pull = await this.deps.source.pull(t, number);
    } catch (err) {
      track.failed('fetched', msg(err));
      return { status: 'error', message: msg(err) };
    }
    const named = ticketKeyOfPr(pull.title, pull.headRef);
    const key = named ?? prKey(number);
    const row = named ? undefined : (this.lastListing?.groups ?? []).flatMap((g) => g.rows).find((r) => this.keyOf(this.target(r.repo), r.number) === this.keyOf(t, number));
    const ticket = named ? undefined : implicitTicket({ title: pull.title, author: pull.author, ...(row?.body ? { body: row.body } : {}) });
    track.done('fetched', named ?? 'no ticket: reviewed against the pull request itself');
    track.running('diff_read');
    const result: ReviewResult = await this.deps.drafter.draft({ repo: t.repoArg, number, key, ...(ticket ? { ticket } : {}) }, { onDiff: () => track.done('diff_read') });
    if (result.kind === 'awaiting_approval') {
      track.done('diff_read');
      track.done('drafted');
      const body = result.body ?? '';
      const proposed = verdictFromCriteria(result.counts);
      const post: PendingPost = { kind: 'review-post', repo: t.repoArg, number, key, body, decisionId: result.decisionId, draftedAt: this.now(), ...(proposed ? { proposed } : {}) };
      this.pending.set(this.keyOf(t, number), post);
      track.running('awaiting_approval', 'the draft is ready; nothing is posted until you approve');
      return { status: 'draft_ready', draftReady: true, body };
    }
    const message = result.kind === 'refused' ? result.reason : result.kind === 'nothing_drafted' ? result.message : result.kind === 'error' ? result.message : 'No review was drafted.';
    track.failed('diff_read', message);
    return { status: result.kind === 'refused' ? 'refused' : result.kind === 'error' ? 'error' : 'nothing_drafted', message };
  }

  // ---------------------------------------------------------------------------------------------- re-check

  /** Re-check: a verdict for each earlier review comment, from the commits since. A draft, held for approval. */
  async draftRecheck(repo: string, number: number): Promise<DraftOutcome> {
    const t = this.target(repo);
    const track = this.track(t, number, 'recheck');
    if (!this.deps.recheck) return { status: 'error', message: 'Re-check is not wired in this host.' };
    track.running('fetched');
    const result = await this.deps.recheck.run({ repo: t, number }, { onFetched: () => track.done('fetched'), onDiff: () => track.done('diff_read') });
    if (result.kind === 'draft') {
      track.done('fetched');
      track.done('diff_read');
      const count = (v: string): number => result.draft.items.filter((i) => i.verdict === v).length;
      const staged = await this.deps.drafter.stage({ key: result.draft.ticketKey ?? 'PR', repo: t.repoArg, number, body: result.draft.body, notAddressed: count('not'), partly: count('partly') });
      if (staged.kind !== 'staged') {
        track.failed('drafted', staged.message);
        return { status: staged.kind === 'error' ? 'error' : 'refused', message: staged.message };
      }
      track.done('drafted', `${result.draft.items.length} comment${result.draft.items.length === 1 ? '' : 's'} checked`);
      const post: PendingPost = {
        kind: 'recheck-post',
        repo: t.repoArg,
        number,
        key: this.keyOf(t, number),
        body: result.draft.body,
        decisionId: staged.decisionId,
        draftedAt: this.now(),
        recheck: result.draft,
      };
      const proposed = verdictFromRecheck(result.draft.items);
      if (proposed) post.proposed = proposed;
      this.pending.set(this.keyOf(t, number), post);
      track.running('awaiting_approval', 'the draft is ready; nothing is posted until you approve');
      return { status: 'draft_ready', draftReady: true, body: result.draft.body, recheck: result.draft };
    }
    const message = result.kind === 'nothing' ? result.message : result.kind === 'refused' ? result.reason : result.message;
    track.failed('fetched', message);
    return { status: result.kind === 'nothing' ? 'nothing_drafted' : result.kind === 'refused' ? 'refused' : 'error', message };
  }

  // ---------------------------------------------------------------------------------------------- the post (approval)

  /**
   * Posts the held draft with a verdict (caveat 1: a review concludes with Approve or Request changes). 2026-10-22: J.O.B.S proposes one (from
   * the criteria it checked, the comments it re-checked, or the review chat's own verdict), and the approval offers BOTH verdicts, the leading
   * one first: the person posts it as it is or overrides it. `verdict` is the person's own click when given (it leads), else J.O.B.S's.
   * In autonomous mode the approval port answers with the leading verdict: the AI decides. With no verdict from anyone, the person decides
   * (a guard: autonomy never guesses). Declined leaves the draft held, posts nothing.
   */
  async approveAndPost(repo: string, number: number, verdict?: PostVerdict, opts: { by?: 'person' | 'jobs'; bare?: boolean; approvedInChat?: boolean; onCard?: boolean } = {}): Promise<DraftOutcome> {
    const t = this.target(repo);
    const key = this.keyOf(t, number);
    const post = this.pending.get(key);
    if (!post) return { status: 'error', message: `There is no drafted review for ${t.repoArg}#${number}. Draft one first.` };
    const action: ViewerAction = post.kind === 'review-post' ? 'review' : 'recheck';
    const track = this.track(t, number, action);
    // The earlier steps are done: the track resumes at the approval.
    for (const id of ['fetched', 'diff_read', 'drafted']) track.done(id);
    track.running('awaiting_approval');
    if (verdict && opts.by === 'jobs') post.proposed = { verdict, why: post.proposed?.why ?? 'the verdict of the review chat' };
    const proposed = post.proposed;
    const lead: PostVerdict | undefined = (opts.by === 'jobs' ? undefined : verdict) ?? proposed?.verdict;
    const order: PostVerdict[] = opts.bare ? ['approve'] : lead === 'request-changes' ? ['request-changes', 'approve'] : ['approve', 'request-changes'];
    const what = post.kind === 'review-post' ? 'review' : 're-check';
    const said = [
      proposed ? `J.O.B.S proposes: ${VERDICT_WORD[proposed.verdict]} (${proposed.why}).` : 'J.O.B.S has no verdict on this draft: pick one.',
      verdict && opts.by !== 'jobs' && proposed && verdict !== proposed.verdict ? `You chose: ${VERDICT_WORD[verdict]}, overriding J.O.B.S.` : '',
      opts.bare ? 'The text was cleared: the approval is posted with no comment.' : '',
      opts.bare ? 'Post it, or cancel to keep the draft.' : 'Post it with either verdict (never a merge), or cancel to keep the draft.',
    ].filter(Boolean).join('\n');
    const given = (opts.approvedInChat || (opts.onCard && opts.by === 'person')) && verdict;
    const approval = given ? { choice: verdict as string, automatic: false } : await this.deps.approvals.request({
      kind: post.kind,
      title: `Post the ${what} on ${t.repoArg}#${number}${lead ? `: ${VERDICT_WORD[lead]}` : ''}`,
      detail: `${said}\n\n${post.body.slice(0, 1500)}${post.body.length > 1500 ? '\n[...]' : ''}`,
      approveLabel: `${VERDICT_WORD[order[0]!]} and post`,
      choices: order.map((v) => ({ label: `${VERDICT_WORD[v]} and post`, value: v })),
      ...(lead ? {} : { guard: 'with no verdict from J.O.B.S, the person picks one' }),
    });
    if (!approval) {
      track.skipped('awaiting_approval', 'declined; nothing was posted');
      track.skipped('posted');
      this.deps.trace(`[jobs-viewers] ${post.kind} ${t.repoArg}#${number}: declined, nothing posted`);
      return { status: 'declined', draftReady: true, body: post.body };
    }
    const chosen: PostVerdict = approval.choice === 'approve' || approval.choice === 'request-changes' ? approval.choice : order[0]!;
    const word = VERDICT_WORD[chosen];
    const overridden = proposed !== undefined && chosen !== proposed.verdict;
    track.done('awaiting_approval', `${approval.automatic ? 'automatic' : opts.approvedInChat ? 'approved in chat' : given ? 'approved on the Verdict card' : 'approved'}: ${word}${overridden ? ' (J.O.B.S proposed otherwise)' : ''}`);
    track.running('posted');
    const posted = await this.deps.drafter.post(post.decisionId, { verdict: chosen, bare: opts.bare === true && chosen === 'approve' });
    if (!posted.posted) {
      track.failed('posted', posted.message);
      this.deps.trace(`[jobs-viewers] ${post.kind} ${t.repoArg}#${number}: post failed - ${posted.message}`);
      const report = await this.deps.breakage?.(post.kind, 'post', { detail: posted.message, decisionId: post.decisionId }).catch(() => undefined);
      return { status: 'error', message: `The post failed: ${posted.message}${report ? ` A breakage report was written to ${report}.` : ''}` };
    }
    this.pending.delete(key);
    track.done('posted');
    if (chosen === 'approve') recordPrAction('approve', t.repoArg, number); // J.O.B.S's own approval is not "outside"
    this.deps.trace(`[jobs-viewers] ${post.kind} ${t.repoArg}#${number}: posted (${word})${approval.automatic ? ' (autonomous: J.O.B.S decided)' : overridden ? ` (the person overrode J.O.B.S's ${VERDICT_WORD[proposed!.verdict]})` : ''} - decision ${post.decisionId}`);
    this.markReviewed(t, number);
    try {
      this.deps.onPosted?.({ kind: post.kind, repo: t.repoArg, number, ...(TICKET_KEY_RE.test(post.key) ? { key: post.key } : {}) });
    } catch (err) {
      this.deps.trace(`[jobs-viewers] after the post of ${t.repoArg}#${number}: ${msg(err)}`);
    }
    return { status: 'posted', posted: true, body: post.body, verdict: chosen, ...(post.recheck ? { recheck: post.recheck } : {}) };
  }

  /**
   * Your review is on the PR now: the listed row says so at once (your latest activity is now), so the queue moves it to Watching ("Reviewed")
   * without waiting for the next listing read, which then confirms it.
   */
  private markReviewed(t: RepoTarget, number: number): void {
    const listing = this.lastListing;
    if (!listing) return;
    const key = this.keyOf(t, number);
    const at = new Date(this.now()).toISOString();
    this.lastListing = { ...listing, groups: listing.groups.map((g) => (g.rows.some((r) => r.key === key) ? { ...g, rows: g.rows.map((r) => (r.key === key ? { ...r, myActivityAt: at } : r)) } : g)) };
  }

  /**
   */
  async useText(repo: string, number: number, body: string): Promise<{ status: 'ok' | 'error' | 'refused'; message?: string }> {
    const t = this.target(repo);
    const key = this.keyOf(t, number);
    const post = this.pending.get(key);
    if (!post) return { status: 'error', message: `There is no drafted review for ${t.repoArg}#${number}. Draft one first.` };
    const text = body.trim();
    if (!text || text === post.body.trim()) return { status: 'ok' };
    const staged = await this.deps.drafter.stage({ key: post.key, repo: t.repoArg, number, body: text, notAddressed: 0, partly: 0 });
    if (staged.kind !== 'staged') return { status: staged.kind === 'error' ? 'error' : 'refused', message: staged.message };
    this.pending.set(key, { ...post, body: text, decisionId: staged.decisionId });
    this.deps.trace(`[jobs-viewers] ${post.kind} ${t.repoArg}#${number}: the edited text is used (decision ${staged.decisionId}, was ${post.decisionId})`);
    return { status: 'ok' };
  }

  /**
   */
  async discardDraft(repo: string, number: number): Promise<boolean> {
    const t = this.target(repo);
    const key = this.keyOf(t, number);
    const post = this.pending.get(key);
    if (!post) return false;
    this.pending.delete(key);
    this.tracks.delete(`${key}|${post.kind === 'review-post' ? 'review' : 'recheck'}`);
    await this.deps.drafter.discard?.(post.decisionId).catch((err: unknown) => this.deps.trace(`[jobs-viewers] ${t.repoArg}#${number}: the draft's decision was not answered (${msg(err)}); the cockpit discards it later`));
    this.deps.trace(`[jobs-viewers] ${post.kind} ${t.repoArg}#${number}: discarded by the person, nothing posted - decision ${post.decisionId}`);
    return true;
  }

  /**
   */
  restoreDraft(d: { repo: string; number: number; key: string; body: string; decisionId: string; draftedAt: number; counts?: { met: number; unmet: number; unclear: number } }): boolean {
    const t = targetOf(d.repo);
    if (!t) return false;
    const key = this.keyOf(t, d.number);
    if (this.pending.has(key)) return false;
    const proposed = verdictFromCriteria(d.counts);
    this.pending.set(key, { kind: 'review-post', repo: t.repoArg, number: d.number, key: d.key, body: d.body, decisionId: d.decisionId, draftedAt: d.draftedAt, ...(proposed ? { proposed } : {}) });
    const track = this.track(t, d.number, 'review');
    for (const id of ['fetched', 'diff_read', 'drafted']) track.done(id);
    track.running('awaiting_approval', 'the draft was kept across a reload; nothing is posted until you approve');
    this.deps.trace(`[jobs-viewers] review-post ${t.repoArg}#${d.number}: the draft is held again after a reload - decision ${d.decisionId}`);
    return true;
  }

  /**
   * The in-depth review's draft of one pull request (review/deepReview.ts step 3), held for the Verdict card exactly like a drafted
   * review: staged as a decision, with J.O.B.S's proposed verdict; the review's milestones wait at the approval. Nothing is posted.
   */
  async holdDeepDraft(d: { repo: string; number: number; key: string; body: string; proposed: ProposedVerdict }): Promise<{ ok: true } | { ok: false; message: string }> {
    const t = this.target(d.repo);
    const staged = await this.deps.drafter.stage({ key: d.key, repo: t.repoArg, number: d.number, body: d.body, notAddressed: 0, partly: 0 });
    if (staged.kind !== 'staged') return { ok: false, message: staged.message };
    this.pending.set(this.keyOf(t, d.number), { kind: 'review-post', repo: t.repoArg, number: d.number, key: d.key, body: d.body, decisionId: staged.decisionId, draftedAt: this.now(), proposed: d.proposed });
    const track = this.track(t, d.number, 'review');
    for (const id of ['fetched', 'diff_read', 'drafted']) track.done(id);
    track.running('awaiting_approval', 'the in-depth review is drafted; nothing is posted until you approve');
    this.deps.trace(`[jobs-viewers] review-post ${t.repoArg}#${d.number}: the in-depth review's draft is held - decision ${staged.decisionId}`);
    return { ok: true };
  }

  /** The ticket a pull request that names none is reviewed against (its own title and description, review/implicitCriteria.ts). */
  async implicitTicketFor(repo: string, number: number): Promise<{ title: string; description: string }> {
    const t = this.target(repo);
    const pull = await this.deps.source.pull(t, number);
    const row = (this.lastListing?.groups ?? []).flatMap((g) => g.rows).find((r) => r.key === this.keyOf(t, number));
    return implicitTicket({ title: pull.title, author: pull.author, ...(row?.body ? { body: row.body } : {}) });
  }

  /** the decisions the drafts held here post from (the cockpit never discards these). */
  draftDecisionIds(): Set<string> {
    return new Set([...this.pending.values()].map((p) => p.decisionId));
  }

  /**
   * The review text the person settled on IN THE REVIEW CHAT, offered for posting on one pull request. It is staged exactly like a
   * drafted review (a decision in the ledger) and then goes through the same approval as every other post: nothing is posted without it.
   */
  /** A review post would go out with no question (autonomous mode, or an opt-in allow-all). */
  postAutomatic(): boolean {
    return this.deps.approvals.automatic?.('review-post') === true;
  }

  /** `approvedInChat`: the person said yes to this exact text and verdict in the chat's confirmation card; no second question is asked here. */
  async postFromChat(repo: string, number: number, body: string, verdict: Exclude<ReviewVerdict, 'comment'>, opts: { approvedInChat?: boolean } = {}): Promise<DraftOutcome> {
    const t = this.target(repo);
    const text = body.trim();
    if (!text) return { status: 'error', message: 'There is no review text to post.' };
    let key = 'PR';
    try {
      const pull = await this.deps.source.pull(t, number);
      key = ticketKeyOfPr(pull.title, pull.headRef) ?? key;
    } catch (err) {
      return { status: 'error', message: msg(err) };
    }
    const staged = await this.deps.drafter.stage({ key, repo: t.repoArg, number, body: text, notAddressed: 0, partly: 0 });
    if (staged.kind !== 'staged') return { status: staged.kind === 'error' ? 'error' : 'refused', message: staged.message };
    this.pending.set(this.keyOf(t, number), { kind: 'review-post', repo: t.repoArg, number, key, body: text, decisionId: staged.decisionId, draftedAt: this.now() });
    // the chat's verdict is J.O.B.S's proposal: the person may override it in the approval; autonomous mode posts it.
    return this.approveAndPost(repo, number, verdict, { by: 'jobs', ...(opts.approvedInChat ? { approvedInChat: true } : {}) });
  }

  // ---------------------------------------------------------------------------------------------- the command-ID contract

  // ---------------------------------------------------------------------------------------------- C3: one review for a multi-repo ticket

  /** The ticket key of a listed PR (title, branch, then description) and every open PR that names it, across all configured repos and hosts. */
  async siblingsOf(repo: string, number: number): Promise<{ key?: string; prs: PrCandidate[] }> {
    const t = this.target(repo);
    const rows = (this.lastListing?.groups ?? []).flatMap((g) => g.rows);
    const here = rows.find((r) => this.keyOf(this.target(r.repo), r.number) === this.keyOf(t, number));
    const key = here ? (ticketKeyOfPr(here.title, here.headRef) ?? ticketKeyOfPr(here.body ?? '', '')) : undefined;
    // M-6: no key resolves -> the PR alone (the `Review - PR-n` fallback chat); the key stays undefined.
    if (!key) return { prs: here ? [{ repo: here.repo, number: here.number, title: here.title, headRef: here.headRef, ...(here.url ? { url: here.url } : {}) }] : [] };
    const pool: PrCandidate[] = rows.map((r) => ({ repo: r.repo, number: r.number, title: r.title, headRef: r.headRef, ...(r.body ? { body: r.body } : {}), ...(r.url ? { url: r.url } : {}) }));
    const hits = (await this.deps.unified?.search?.(key).catch(() => [])) ?? [];
    const prs = siblingPrs(key, pool, hits);
    if (here && !prs.some((p) => this.keyOf(this.target(p.repo), p.number) === this.keyOf(t, number))) prs.unshift({ repo: here.repo, number: here.number, title: here.title, headRef: here.headRef, url: here.url });
    return { key, prs };
  }

  /**
   * a repo named without its host (`owner/name`, as a model often writes it) gets the host of the same repo in the listing or the
   * configured repos, else the one host every configured repo is on. A repo that names its host, or one J.O.B.S cannot place, is left as it is.
   */
  qualifyRepo(repo: string): string {
    const ref = parseRepoRef(repo);
    if (!ref || ref.explicitHost) return repo;
    const slug = `${ref.owner}/${ref.repo}`.toLowerCase();
    const listed = (this.lastListing?.groups ?? []).flatMap((g) => g.rows).find((r) => targetOf(r.repo)?.slug.toLowerCase() === slug);
    if (listed) return targetOf(listed.repo)!.repoArg;
    const targets = this.deps.targets();
    const configured = targets.find((t) => t.slug.toLowerCase() === slug);
    if (configured) return configured.repoArg;
    const hosts = [...new Set(targets.map((t) => t.host.toLowerCase()))];
    return hosts.length === 1 && hosts[0] !== 'github.com' ? `${hosts[0]}/${ref.owner}/${ref.repo}` : repo;
  }

  /**
   * does this listed PR still need your review (none from you yet, or commits after it)? Undefined when it is not in the listing
   * (a search hit on another host): the caller keeps it. Your own PR never does.
   */
  needsMyReview(repo: string, number: number): boolean | undefined {
    const t = targetOf(repo);
    if (!t) return undefined;
    const row = (this.lastListing?.groups ?? []).flatMap((g) => g.rows).find((r) => r.key === this.keyOf(t, number));
    if (!row) return undefined;
    const me = this.lastListing?.me ?? '';
    if (me && row.author.toLowerCase() === me.toLowerCase()) return false;
    return !row.myActivityAt || hasNewCommitsSinceMe(row);
  }

  /**
   * Whose pull request this is, and what GitHub CI says about it, from the last listing. A PR that is not in the listing cannot be
   * shown to be yours or J.O.B.S's, so it is foreign.
   */
  reviewFacts(repo: string, number: number): { ownership: PrOwnership; ci?: { state: string; checks: { name: string; conclusion: string | null }[] } } {
    const t = targetOf(repo);
    const row = t ? (this.lastListing?.groups ?? []).flatMap((g) => g.rows).find((r) => r.key === this.keyOf(t, number)) : undefined;
    if (!row) return { ownership: 'foreign' };
    const ownership = row.mine ? 'own' : prOwnership({ author: row.author, me: this.lastListing?.me ?? '', ...(row.body ? { body: row.body } : {}) });
    const state = row.ci === 'passing' ? 'SUCCESS' : row.ci === 'failing' ? 'FAILURE' : row.ci === 'pending' ? 'PENDING' : '';
    return { ownership, ci: { state, checks: row.failingChecks.map((name) => ({ name, conclusion: 'FAILURE' })) } };
  }

  /**
   * Every open PR that names the ticket key (the listing, then the search on each host), when the key is already known: a review chat opened by a
   * click on one PR, or by `/handoff`, still reviews the whole ticket. `searchMs` bounds the search; past it the listing alone answers.
   */
  async siblingsOfKey(key: string, opts: { searchMs?: number } = {}): Promise<PrCandidate[]> {
    const rows = (this.lastListing?.groups ?? []).flatMap((g) => g.rows);
    const pool: PrCandidate[] = rows.map((r) => ({ repo: r.repo, number: r.number, title: r.title, headRef: r.headRef, ...(r.body ? { body: r.body } : {}), ...(r.url ? { url: r.url } : {}) }));
    const search = this.deps.unified?.search?.(key).catch(() => []) ?? Promise.resolve([]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = opts.searchMs === undefined ? search : Promise.race([search, new Promise<PrCandidate[]>((r) => (timer = setTimeout(() => r([]), opts.searchMs)))]);
    const hits = await bounded.finally(() => timer && clearTimeout(timer));
    return siblingPrs(key, pool, hits);
  }

  /**
   */
  async dispatchUnified(key: string, prs: PrCandidate[], opts: { chat?: boolean } = {}): Promise<{ status: 'unified' | 'background'; key: string; prs: string[]; message: string }> {
    if (!this.deps.unified) throw new Error('The unified review is not wired in this host.');
    const list = prs.map((p) => `${p.repo}#${p.number}`);
    if (!opts.chat && this.deps.unified.background) {
      const out = await this.deps.unified.background(key, prs);
      this.deps.trace(`[jobs-viewers] in-depth review ${key} in the background: ${list.join(', ')}`);
      return { status: 'background', key, prs: list, message: out.message };
    }
    await this.deps.unified.open(key, prs);
    this.deps.trace(`[jobs-viewers] unified review ${key}: one chat for ${list.join(', ')}`);
    return { status: 'unified', key, prs: list, message: `Reviewing ${prs.length} pull request${prs.length === 1 ? '' : 's'} of ${key} in the chat Review - ${key}: ${shortPrList(prs)}.` };
  }

  /**
   */
  async dispatchReview(repo: string, number: number, opts: { single?: boolean; chat?: boolean } = {}): Promise<{ status: string; draftReady?: boolean; posted?: boolean; message?: string; key?: string; prs?: string[] }> {
    const sib = this.deps.unified && !opts.single ? await this.siblingsOf(repo, number).catch(() => undefined) : undefined;
    if (sib && sib.prs.length >= 1) return this.dispatchUnified(sib.key ?? prKey(number), sib.prs, opts.chat ? { chat: true } : {});
    const drafted = await this.draftReview(repo, number);
    return this.afterDraft(repo, number, drafted, 'review-post');
  }

  /** `jobs.prs.recheck` */
  async dispatchRecheck(repo: string, number: number): Promise<{ status: string; draftReady?: boolean; posted?: boolean; message?: string }> {
    const drafted = await this.draftRecheck(repo, number);
    return this.afterDraft(repo, number, drafted, 'recheck-post');
  }

  /**
   * Caveat 1: every review concludes with a verdict. 2026-10-22: J.O.B.S proposes it; in autonomous mode J.O.B.S posts its verdict at once (the
   * AI decides); otherwise the draft waits for the person, who posts it as proposed or overrides it.
   */
  private async afterDraft(repo: string, number: number, drafted: DraftOutcome, _kind: WriteKind): Promise<{ status: string; draftReady?: boolean; posted?: boolean; message?: string }> {
    if (drafted.status !== 'draft_ready') return { status: drafted.status, ...('message' in drafted ? { message: drafted.message } : {}) };
    const proposed = this.pendingPost(repo, number)?.proposed;
    if (proposed && this.deps.approvals.automatic?.(_kind) === true) {
      const out = await this.approveAndPost(repo, number, proposed.verdict, { by: 'jobs' });
      if (out.status === 'posted') return { status: 'posted', posted: true, message: `Posted by J.O.B.S (autonomous): ${VERDICT_WORD[proposed.verdict]}, ${proposed.why}.` };
      return { status: out.status, ...('message' in out ? { message: out.message } : {}) };
    }
    const lead = proposed ? `J.O.B.S proposes ${VERDICT_WORD[proposed.verdict]} (${proposed.why}). ` : '';
    return { status: 'draft_ready', draftReady: true, message: `The draft is ready. ${lead}Post it with that verdict or override it.` };
  }
}
