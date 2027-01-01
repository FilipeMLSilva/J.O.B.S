// The queue state engine: one named state per ticket, pull request and J.O.B.S run, deterministically, from the
// GitHub / Jira data. Pure: `now`, the current user and the data come in; nothing is read. The existing viewers and the Inbox show
// the state pill and the person now; the stage U cockpit queue is built on the same output.
//
//
//   Group      State                      Rule                                                              Person    Tone
//   Needs you  Needs refinement           a newly created ticket entering the backlog                       reporter  yellow
//   Needs you  Needs review / Re-review   a PR with no approval from you, OR new commits after your last
//                                         comment or review                                                 author    yellow; RED once MORE THAN 3 days since the PR was created
//   Needs you  Needs decision             a J.O.B.S run at an approval gate (commit, push, PR)              assignee  yellow
//   Needs you  Needs HITL validation      a J.O.B.S run waiting for a human to validate an output           assignee  yellow
//   Needs you  Changes requested          YOUR PR with changes requested                                    author    yellow; RED when unaddressed for MORE THAN 2 days
//   Needs you  Comments to address        YOUR PR with 1+ approval but review threads still unresolved      author    yellow
//   Needs you  Blocked                    YOUR PR with merge conflicts or a "blocked" label                 author    red
//   Needs you  CI failed                  YOUR PR whose CI failed                                           author    red
//   Running    Ongoing                    in progress, with its own chat                                    assignee  blue
//   Watching   Reviewed                   you commented/reviewed and there are no new commits since         author    green
//   Watching   Ready to merge             Mergeable (`mergeability`): 1+ approval and no changes requested, 0 unresolved threads, CI passing (or
//                                         none), mergeStateStatus CLEAN (HAS_HOOKS / UNSTABLE only with CI passing), mergeable MERGEABLE   author    green
//              BEHIND says "Branch is behind main", DIRTY / CONFLICTING says "Has conflicts" (2026-10-20, C2).
//   Watching   Waiting on CI              YOUR PR, CI still running                                         author    yellow
//   Watching   Waiting on reviews         YOUR PR, CI passed (or none), not yet approved                    author    green
//   Watching   In Progress by Other       a ticket started (In Progress, In Review, ...) by someone else, or by nobody  assignee  blue
//   Backlog    (everything else)                                                                            reporter or assignee   grey
//
//
// Ignore patterns are applied BEFORE the states (an ignored item is hidden, not counted in "Needs you", never raises anything), and
// a pending approval or a run J.O.B.S started is never ignored.

import { ignoreMatcher, partitionIgnored, prFilterItem, ticketFilterItem, type FilterItem, type IgnoreMatcher } from '../viewers/filter.js';
import { keysInText } from '../live/knownProjects.js';
import { selfMatcher, type SelfIds } from './identity.js';
import { classifyItsm, itsmMeta, stateKind, type Counterpart } from '../itsm/model.js';
import { resolveCounterparts } from '../itsm/links.js';
import type { ItsmLink, ItsmNeed, ItsmPhase, ItsmRecord } from '../itsm/types.js';

export const DAY_MS = 86_400_000;
/** A PR waiting for your review turns red when MORE than this many days have passed since it was created. */
export const REVIEW_RED_AFTER_MS = 3 * DAY_MS;
/** Changes requested on your PR turn red when unaddressed for MORE than this long (counted from the change request: READING). */
export const CHANGES_RED_AFTER_MS = 2 * DAY_MS;

export type Group = 'itsm' | 'needs-you' | 'running' | 'watching' | 'ready' | 'backlog';
export type Tone = 'yellow' | 'red' | 'blue' | 'green' | 'grey';
export type StateId =
  | 'needs-refinement'
  | 'needs-review'
  | 're-review'
  | 'needs-decision'
  | 'needs-hitl'
  | 'needs-gate'
  | 'chat-asks'
  | 'needs-input'
  | 'chat-idle'
  | 'adhoc'
  | 'dispatched'
  | 'agent-ready'
  | 'changes-requested'
  | 'comments-to-address'
  | 'blocked'
  | 'ci-failed'
  | 'ongoing'
  | 'reviewed'
  | 'ready-to-merge'
  | 'waiting-on-ci'
  | 'waiting-on-reviews'
  | 'pipelines-running'
  | 'pipelines-stuck'
  | 'pipelines-passed'
  | 'draft-running'
  | 'wiz-findings'
  | 'ready-for-review'
  | 'in-progress-other'
  | 'draft'
  | 'itsm'
  | 'backlog-ready'
  | 'queued'
  | 'backlog';
export type PersonRole = 'reporter' | 'author' | 'assignee' | 'none';

/** The CSS custom property each tone is drawn with (defined by the viewer or the cockpit, per theme). */
export const TONE_TOKEN: Readonly<Record<Tone, string>> = {
  yellow: '--queue-yellow',
  red: '--state-fault',
  blue: '--queue-blue',
  green: '--queue-green',
  grey: '--queue-grey',
};

export interface QueueState {
  group: Group;
  id: StateId;
  /** The pill text. */
  label: string;
  tone: Tone;
  /** Who the row names. May be ''. */
  person: string;
  personRole: PersonRole;
  /** One short sentence: why this state (for the tooltip). */
  reason: string;
}

const STATE: Record<StateId, { group: Group; label: string; tone: Tone; role: PersonRole }> = {
  'needs-refinement': { group: 'needs-you', label: 'Needs refinement', tone: 'yellow', role: 'reporter' },
  'needs-review': { group: 'needs-you', label: 'Needs review', tone: 'yellow', role: 'author' },
  're-review': { group: 'needs-you', label: 'Re-review', tone: 'yellow', role: 'author' },
  'needs-decision': { group: 'needs-you', label: 'Needs decision', tone: 'yellow', role: 'assignee' },
  'needs-hitl': { group: 'needs-you', label: 'Needs HITL validation', tone: 'yellow', role: 'assignee' },
  'needs-gate': { group: 'needs-you', label: 'Needs you', tone: 'yellow', role: 'assignee' },
  'chat-asks': { group: 'needs-you', label: 'Needs input', tone: 'yellow', role: 'assignee' },
  'needs-input': { group: 'needs-you', label: 'Needs input', tone: 'yellow', role: 'assignee' },
  'chat-idle': { group: 'needs-you', label: 'Stopped', tone: 'yellow', role: 'assignee' },
  'changes-requested': { group: 'needs-you', label: 'Changes requested', tone: 'yellow', role: 'author' },
  'comments-to-address': { group: 'needs-you', label: 'Comments to address', tone: 'yellow', role: 'author' },
  blocked: { group: 'needs-you', label: 'Blocked', tone: 'red', role: 'author' },
  'ci-failed': { group: 'needs-you', label: 'Pipelines Failed', tone: 'red', role: 'author' },
  'wiz-findings': { group: 'needs-you', label: 'Wiz findings', tone: 'red', role: 'author' },
  // "when pipelines are running, move the task to Watching but keep it blue; only bump to Needs you when it's finished or fails".
  'pipelines-running': { group: 'watching', label: 'Pipelines Running', tone: 'blue', role: 'author' },
  // Watching must not hide a stuck pipeline: no check started in time, or one pending too long, comes back to Needs you.
  'pipelines-stuck': { group: 'needs-you', label: 'Pipelines not progressing', tone: 'yellow', role: 'author' },
  'pipelines-passed': { group: 'needs-you', label: 'Pipelines Passed', tone: 'green', role: 'author' },
  'draft-running': { group: 'watching', label: 'Pipelines Running', tone: 'blue', role: 'author' },
  'ready-for-review': { group: 'needs-you', label: 'Ready to Review', tone: 'green', role: 'author' },
  ongoing: { group: 'running', label: 'Ongoing', tone: 'blue', role: 'assignee' },
  adhoc: { group: 'running', label: 'Ongoing', tone: 'blue', role: 'assignee' },
  dispatched: { group: 'running', label: 'Working', tone: 'blue', role: 'assignee' },
  'agent-ready': { group: 'needs-you', label: 'Ready', tone: 'yellow', role: 'assignee' },
  reviewed: { group: 'watching', label: 'Reviewed', tone: 'green', role: 'author' },
  'ready-to-merge': { group: 'watching', label: 'Ready to merge', tone: 'green', role: 'author' },
  'waiting-on-ci': { group: 'watching', label: 'Waiting on CI', tone: 'yellow', role: 'author' },
  'waiting-on-reviews': { group: 'watching', label: 'Waiting on reviews', tone: 'green', role: 'author' },
  'in-progress-other': { group: 'watching', label: 'In Progress by Other', tone: 'blue', role: 'assignee' },
  draft: { group: 'backlog', label: 'Draft', tone: 'grey', role: 'author' },
  // An ITSM item's label and tone come from itsm/model.ts classifyItsm (the SLA colour, the phase wording); this row is only its home.
  itsm: { group: 'itsm', label: 'ITSM', tone: 'grey', role: 'assignee' },
  // A backlog ticket the PO marked Backlog ready (jobs.po.lifecycle): its own group above Backlog.
  'backlog-ready': { group: 'ready', label: 'Ready', tone: 'green', role: 'reporter' },
  // Waiting its turn in a mass Jira action (jira/pacer.ts)
  queued: { group: 'running', label: 'Queued', tone: 'blue', role: 'assignee' },
  backlog: { group: 'backlog', label: 'Backlog', tone: 'grey', role: 'reporter' },
};

function make(id: StateId, person: string | null | undefined, reason: string, over: { tone?: Tone; label?: string; role?: PersonRole } = {}): QueueState {
  const s = STATE[id];
  return { group: s.group, id, label: over.label ?? s.label, tone: over.tone ?? s.tone, person: person ?? '', personRole: over.role ?? s.role, reason };
}

const ms = (iso: string | undefined): number => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : NaN;
};

// ----------------------------------------------------------------------------------------------------------- pull requests

/** What the state engine needs of a PR. `PrRow` satisfies it (the PRs Viewer fills the optional fields from its GraphQL read). */
export interface PrInput {
  repo: string;
  number: number;
  title: string;
  author: string;
  /** ISO time the PR was opened. */
  createdAt?: string;
  /** Whole days since it was opened, when `createdAt` is not known. */
  ageDays?: number;
  draft: boolean;
  labels?: readonly string[];
  /** The head branch (`branch:` ignore patterns match it). */
  headRef?: string;
  ci: 'passing' | 'failing' | 'pending' | 'none';
  review: 'approved' | 'changes_requested' | 'pending' | 'none';
  merge: 'clean' | 'conflicts' | 'blocked' | 'behind' | 'unknown';
  /** C2: GitHub's own `mergeStateStatus`, lowercase (clean, dirty, blocked, behind, unstable, has_hooks, draft, unknown). Absent: read from `merge`. */
  mergeStatus?: string;
  /** C2: GitHub's `mergeable` (true MERGEABLE, false CONFLICTING, null UNKNOWN). Absent: read from `merge`. */
  mergeable?: boolean | null;
  /** ISO time of the newest commit on the PR. */
  lastCommitAt?: string;
  /** At least one check has started on the head commit. Absent: not known (the 30-minute rule is not applied). */
  checksStarted?: boolean;
  /** When the oldest check still running on the head commit started (ISO). Absent: none is running, or not known. */
  checksSince?: string;
  /** ISO time of the most recent "changes requested" review that still stands. */
  changesRequestedAt?: string;
  /** The newest feedback from someone other than the author (a commenting review or a comment), and who left it. */
  feedbackAt?: string;
  feedbackBy?: string;
  /** The author's newest comment or review. */
  authorRepliedAt?: string;
  /** ISO time of YOUR latest comment or review on it (any state). */
  myActivityAt?: string;
  /** your latest decisive review on it is an approval that still stands (not dismissed, not followed by a change request). */
  myApproved?: boolean;
  /** you let the new commits through ("Ignore re-review") at the current head commit; your approval stands, so no re-review. */
  reReviewIgnored?: boolean;
  /** Review threads not resolved yet. Absent (a listing that cannot tell): never blocks. */
  unresolvedThreads?: number;
  /** True when a review draft of J.O.B.S is waiting for your approval on it. */
  pendingApproval?: boolean;
  /** True when J.O.B.S started the work on it. */
  startedByJobs?: boolean;
  /** Every "changes requested" was answered with commits after it (or the reviewer is asked again): it waits on their new review. */
  changesAddressed?: boolean;
  /** The reviewers who requested changes and are not asked to review again yet (J.O.B.S asks them). */
  reRequest?: readonly string[];
  /** the names of the failing checks (a "Wiz" one is a Wiz finding). */
  failingChecks?: readonly string[];
  /** who has a change request standing on it (their latest decisive review); a Wiz app among them is a blocking Wiz finding. */
  blockedBy?: readonly string[];
}

/** constants, not settings. Pipelines pending with no check started this long after the newest push are not progressing. */
export const PIPELINES_NOT_STARTED_MS = 30 * 60_000;
/** ...and a check still pending this long after it is too. */
export const PIPELINES_PENDING_MS = 2 * 3_600_000;

/**
 * Why a pending pipeline is not progressing, or undefined while it is (or while no time to count from is known).
 *a commit's own date is not when it was pushed. "Not started" counts from the later of the commit and the pull request's opening; "pending too
 * long" counts from when the oldest check still running started.
 */
export function pipelinesStuck(pr: Pick<PrInput, 'ci' | 'lastCommitAt' | 'checksStarted' | 'checksSince' | 'createdAt'>, now: number): string | undefined {
  if (pr.ci !== 'pending') return undefined;
  const commit = ms(pr.lastCommitAt);
  if (!Number.isFinite(commit)) return undefined;
  const opened = ms(pr.createdAt);
  const pushed = Number.isFinite(opened) ? Math.max(commit, opened) : commit;
  if (pr.checksStarted === false) {
    const age = now - pushed;
    return age > PIPELINES_NOT_STARTED_MS ? `no check has started ${Math.round(age / 60_000)} minutes after the last push; one may be waiting on an approval or a workflow that never triggered` : undefined;
  }
  const running = ms(pr.checksSince);
  // a check started and none is known to be running (a pending status from another CI, or an older listing): counted from the push, as before
  const age = now - (Number.isFinite(running) ? Math.max(running, pushed) : pushed);
  if (age > PIPELINES_PENDING_MS) return `a check has been running for more than ${Math.floor(PIPELINES_PENDING_MS / 3_600_000)} hours${Number.isFinite(running) ? ` (since ${new Date(running).toISOString().slice(11, 16)} UTC)` : ''}`;
  return undefined;
}

const WIZ = /\bwiz\b|wiz[-_ ]?(scan|security|code|app|cli|bot)|wiz\[bot\]|wiz-/i;

/** a Wiz finding blocks the pull request: a failing Wiz check, or a change request standing from the Wiz app. */
export function wizBlocking(pr: Pick<PrInput, 'failingChecks' | 'blockedBy'>): boolean {
  return (pr.failingChecks ?? []).some((c) => WIZ.test(c)) || (pr.blockedBy ?? []).some((u) => WIZ.test(u));
}

function hasConflicts(pr: Pick<PrInput, 'merge' | 'mergeStatus' | 'mergeable'>): boolean {
  return pr.merge === 'conflicts' || pr.mergeStatus === 'dirty' || pr.mergeable === false;
}

/**
 */
export function readyForReview(pr: Pick<PrInput, 'draft' | 'ci' | 'review' | 'labels' | 'merge' | 'mergeStatus' | 'mergeable' | 'failingChecks' | 'blockedBy'>): boolean {
  return !pr.draft && (pr.ci === 'passing' || pr.ci === 'none') && pr.review !== 'changes_requested' && !wizBlocking(pr) && !hasConflicts(pr) && !isBlockedLabel(pr.labels);
}

const BLOCKED_LABEL = /(^|[\s:_/-])blocked($|[\s:_/-])|do[ -]?not[ -]?merge/i;

export function isBlockedLabel(labels: readonly string[] | undefined): boolean {
  // "not blocked" and "unblocked" are the opposite of a blocked label.
  return (labels ?? []).some((l) => BLOCKED_LABEL.test(l.replace(/\bnot[-_ ]?blocked\b/gi, '')));
}

function openedAt(pr: Pick<PrInput, 'createdAt' | 'ageDays'>, now: number): number {
  const t = ms(pr.createdAt);
  if (Number.isFinite(t)) return t;
  return pr.ageDays !== undefined ? now - pr.ageDays * DAY_MS : now;
}

/** True when MORE than 3 days have passed since the PR was created (exactly 3 days is still yellow). */
export function reviewIsOverdue(pr: Pick<PrInput, 'createdAt' | 'ageDays'>, now: number): boolean {
  return now - openedAt(pr, now) > REVIEW_RED_AFTER_MS;
}

/** True when the changes were requested more than 2 days ago and no commit came after the request. Unknown times are never red. */
export function changesUnaddressedTooLong(pr: Pick<PrInput, 'changesRequestedAt' | 'lastCommitAt'>, now: number): boolean {
  const asked = ms(pr.changesRequestedAt);
  if (!Number.isFinite(asked)) return false;
  const commit = ms(pr.lastCommitAt);
  const addressed = Number.isFinite(commit) && commit > asked;
  return !addressed && now - asked > CHANGES_RED_AFTER_MS;
}

/** True when there are commits after your last comment or review. Without a last activity time or a commit time: false. */
/**
 * Feedback on MY pull request that nothing answered yet: someone else commented (in a review or the conversation) after my last push and my
 * last reply. A push or a reply answers it; then the PR waits on its reviewers again.
 */
export function unansweredFeedback(pr: Pick<PrInput, 'feedbackAt' | 'lastCommitAt' | 'authorRepliedAt'>): boolean {
  const said = ms(pr.feedbackAt);
  if (!said) return false;
  // A time that is not known is no answer (NaN made every comparison false)
  return said > Math.max(ms(pr.lastCommitAt) || 0, ms(pr.authorRepliedAt) || 0);
}

/**
 * A change request that still stands and is yours (your last activity is at or after it), answered by the pull request's author (a comment, a thread
 * reply or a review) after your last comment or review.
 */
export function authorAnsweredMyChanges(pr: Pick<PrInput, 'myActivityAt' | 'changesRequestedAt' | 'authorRepliedAt'>): boolean {
  const mine = ms(pr.myActivityAt);
  const asked = ms(pr.changesRequestedAt);
  const answered = ms(pr.authorRepliedAt);
  return Number.isFinite(mine) && Number.isFinite(asked) && Number.isFinite(answered) && mine >= asked && answered > mine;
}

export function hasNewCommitsSinceMe(pr: Pick<PrInput, 'myActivityAt' | 'lastCommitAt'>): boolean {
  const mine = ms(pr.myActivityAt);
  const commit = ms(pr.lastCommitAt);
  return Number.isFinite(mine) && Number.isFinite(commit) && commit > mine;
}

// -------------------------------------------------------------------------------------------------------------- mergeability

export type MergeCheckId = 'comments' | 'ci' | 'approval' | 'branch' | 'conflicts';
export interface MergeCheck {
  id: MergeCheckId;
  ok: boolean;
  /** One plain line: what holds, or what does not. */
  text: string;
  /** Not passed YET, still under way (running checks). */
  pending?: boolean;
}
export interface Mergeability {
  /** True when EVERY check holds: the Merge button is enabled only then. */
  ok: boolean;
  checks: MergeCheck[];
  /** One sentence listing what holds (ok) or what fails. */
  reason: string;
}

/**
 */
export function mergeability(pr: Pick<PrInput, 'ci' | 'review' | 'merge' | 'draft' | 'unresolvedThreads' | 'mergeStatus' | 'mergeable'> & { behindBy?: number; behindUnknown?: boolean }): Mergeability {
  const open = pr.unresolvedThreads ?? 0;
  // A source that cannot tell at all (no raw fields, coarse 'unknown': an Inbox snapshot) never blocks, like an unknown thread count; the Merge click requires the raw fields.
  const blind = pr.mergeStatus === undefined && pr.mergeable === undefined && pr.merge === 'unknown';
  const coarse = blind ? 'clean' : { clean: 'clean', conflicts: 'dirty', behind: 'behind', blocked: 'blocked', unknown: 'unknown' }[pr.merge];
  const status = (pr.mergeStatus ?? coarse).toLowerCase();
  const ciGood = pr.ci === 'passing' || pr.ci === 'none';
  const mergeable = pr.mergeable !== undefined ? pr.mergeable : pr.merge === 'clean' || blind ? true : pr.merge === 'conflicts' ? false : null;
  // Any commit on the base the branch lacks blocks it,
  // whether or not branch protection asks for an up-to-date branch
  const behind = pr.behindBy ?? 0;
  // The read of "how far behind" failed: unknown is not up to date. Fail closed: Merge stays off, with the reason, until a read succeeds.
  const branchOk = pr.behindUnknown !== true && behind === 0 && (status === 'clean' || ((status === 'has_hooks' || status === 'unstable') && pr.ci === 'passing'));
  const conflictFree = status !== 'dirty' && mergeable === true;
  const hasConflicts = status === 'dirty' || mergeable === false;
  const checks: MergeCheck[] = [
    { id: 'comments', ok: open === 0, text: open === 0 ? 'No unresolved review comments' : `${open} review thread${open === 1 ? ' is' : 's are'} still unresolved` },
    { id: 'ci', ok: ciGood, text: pr.ci === 'passing' ? 'CI passing' : pr.ci === 'none' ? 'No CI checks' : pr.ci === 'failing' ? 'CI failed' : 'CI is still running', ...(pr.ci === 'pending' ? { pending: true } : {}) },
    {
      id: 'approval',
      ok: pr.review === 'approved',
      text: pr.review === 'approved' ? 'Approved' : pr.review === 'changes_requested' ? 'Changes requested' : 'Not approved yet',
    },
    {
      id: 'branch',
      ok: !pr.draft && branchOk,
      text: pr.draft
        ? 'Still a draft'
        : pr.behindUnknown === true
          ? 'Could not check whether the branch is behind main (retry)'
          : branchOk
          ? 'Branch is up to date'
          : behind > 0
            ? `Branch is ${behind} commit${behind === 1 ? '' : 's'} behind main`
            : status === 'behind'
            ? 'Branch is behind main'
            : status === 'dirty'
              ? 'Branch cannot be merged as it is'
              : status === 'blocked'
                ? 'Blocked by the branch rules'
                : status === 'unstable' || status === 'has_hooks'
                  ? 'Branch checks are not passing'
                  : 'GitHub has not said yet whether the branch is up to date',
    },
    { id: 'conflicts', ok: conflictFree, text: conflictFree ? 'No conflicts' : hasConflicts ? 'Has conflicts' : 'GitHub has not said yet whether there are conflicts' },
  ];
  const ok = checks.every((c) => c.ok);
  const reason = ok
    ? `Mergeable: no unresolved comments, ${pr.ci === 'none' ? 'no CI checks' : 'CI passing'}, approved, branch up to date, no conflicts`
    : checks.filter((c) => !c.ok).map((c) => c.text).join('; ');
  return { ok, checks, reason };
}

export function classifyPr(pr: PrInput, ctx: { now: number; me: string }): QueueState {
  const now = ctx.now;
  const mine = ctx.me !== '' && pr.author.toLowerCase() === ctx.me.toLowerCase();
  const who = pr.author;

  if (mine) {
    // YOUR PR. Severity order when several apply: Blocked, Wiz findings, Pipelines Failed, Changes requested; then the pipelines.
    if (hasConflicts(pr) || isBlockedLabel(pr.labels)) return make('blocked', who, hasConflicts(pr) ? 'Has conflicts' : 'it carries a blocked label');
    if (wizBlocking(pr)) {
      const what = [...(pr.failingChecks ?? []).filter((c) => WIZ.test(c)), ...(pr.blockedBy ?? []).filter((u) => WIZ.test(u)).map((u) => `a change request from ${u}`)];
      return make('wiz-findings', who, `Wiz blocks it: ${what.join(', ')}`);
    }
    if (pr.ci === 'failing') return make('ci-failed', who, (pr.failingChecks ?? []).length ? `the pipelines failed: ${pr.failingChecks!.join(', ')}` : 'the pipelines failed');
    if (pr.review === 'changes_requested') {
      const red = changesUnaddressedTooLong(pr, now);
      return make('changes-requested', who, red ? 'changes were requested more than 2 days ago and nothing was pushed since' : 'changes were requested', red ? { tone: 'red' } : {});
    }
    if (unansweredFeedback(pr)) return make('comments-to-address', who, `${pr.feedbackBy ?? 'a reviewer'} commented after your last push; address it or reply`);
    const stuck = pipelinesStuck(pr, now);
    if (stuck) return make('pipelines-stuck', who, `${stuck}. It is back in Needs you so a stuck pipeline is not hidden under Watching.`);
    if (pr.draft) {
      if (pr.ci === 'pending') return make('draft-running', who, 'your draft; its pipelines are running. It comes back to Needs you when they pass or fail.');
      return pr.ci === 'passing'
        ? make('pipelines-passed', who, 'your draft; its pipelines passed. Mark it ready for review when it is.')
        : make('pipelines-passed', who, 'your draft has no pipelines. Mark it ready for review when it is.', { label: 'No pipelines' });
    }
    if (pr.ci === 'pending') return make('pipelines-running', who, 'its pipelines are running');
    if (pr.review === 'approved') {
      const open = pr.unresolvedThreads ?? 0;
      if (open > 0) return make('comments-to-address', who, `approved, but ${open} review thread${open === 1 ? ' is' : 's are'} still unresolved`);
      const m = mergeability(pr);
      if (m.ok) return make('ready-to-merge', who, m.reason);
      if ((pr.mergeStatus ?? pr.merge) === 'behind') return make('blocked', who, 'Branch is behind main', { tone: 'yellow', label: 'Behind main' });
      return make('waiting-on-reviews', who, m.reason);
    }
    if (pr.changesAddressed) {
      const again = pr.reRequest ?? [];
      return make('waiting-on-reviews', who, again.length > 0 ? `the requested changes were pushed; ${again.join(', ')} ${again.length === 1 ? 'is' : 'are'} being asked to review again` : 'the requested changes were pushed; waiting for the new review');
    }
    return make('waiting-on-reviews', who, 'the pipelines passed; waiting for a review');
  }

  // SOMEONE ELSE'S PR.
  if (pr.myActivityAt !== undefined && pr.myActivityAt !== '') {
    const letThrough = pr.reReviewIgnored === true && pr.myApproved === true;
    if (hasNewCommitsSinceMe(pr) && !letThrough) return make('re-review', who, 'new commits after your last comment or review', reviewIsOverdue(pr, now) ? { tone: 'red' } : {});
    // An answer is
    // a reason to look again too
    if (authorAnsweredMyChanges(pr)) return make('re-review', who, 'the author answered your requested changes in comments after your last comment or review', reviewIsOverdue(pr, now) ? { tone: 'red' } : {});
    const m = mergeability(pr);
    if (m.ok) return make('ready-to-merge', who, m.reason);
    const approved = pr.review === 'approved';
    const why = letThrough && hasNewCommitsSinceMe(pr) ? 'you approved it and let the new commits through' : approved && (pr.mergeStatus ?? pr.merge) === 'behind' ? 'Branch is behind main' : approved && (pr.merge === 'conflicts' || pr.mergeStatus === 'dirty') ? 'Has conflicts' : 'you commented or reviewed and nothing was pushed since';
    return make('reviewed', who, why);
  }
  if (pr.draft) return make('draft', who, 'a draft pull request');
  return make('needs-review', who, 'no review from you yet', reviewIsOverdue(pr, now) ? { tone: 'red' } : {});
}

// --------------------------------------------------------------------------------------------------------------------- tickets

export const DONE_RE = /^(done|closed|resolved|complete|completed|released|won't do|cancell?ed)$/i;
export const STARTED_RE = /progress|develop|doing|started|review|testing|qa\b/i;

export interface TicketInput {
  key: string;
  summary: string;
  status: string;
  assignee: string | null;
  /** not a row of the board's planning view (inbox/board.ts markOffBacklog): shown only when it is the person's or has a branch with changes. */
  offBacklog?: boolean;
  reporter?: string | null;
  /** ISO creation time. */
  created?: string;
  issuetype?: string;
  labels?: readonly string[];
  components?: readonly string[];
  /** The Jira Team, for `team:` in jobs.tickets.ignore (`null`: none; absent: not known). */
  team?: { id: string; name: string } | null;
  /** Its status sits in a column PO mode's board reads as Ready: the Ready group (inbox/board.ts readyStatusesOf). */
  ready?: boolean;
  /** True when the current sprint holds it. */
  sprint?: boolean;
  /** `added`: created in the last 7 days (the board's own window). */
  recent?: 'added' | 'updated';
  /** The ticket's description, when the board read has it: a ticket that names an ITSM number in it is that item's counterpart. */
  description?: string;
  /** True when the backlog refinement already ran for it (the "refined" badge). */
  refined?: boolean;
  pendingApproval?: boolean;
  /** J.O.B.S has the ticket's Dev chat (the person started it there); no chat and no run means J.O.B.S has not started it. */
  chat?: boolean;
  /** M6: Jira's own priority name (the Backlog pill text). None: no pill. */
  priority?: string;
  /** M6: its place in Jira's priority list (0 = the highest) out of how many. Absent (the list could not be read): the name decides. */
  priorityPos?: number;
  priorityCount?: number;
  /** the ticket's branches on GitHub that have commits beyond their default branch (one per repository it is implemented in). */
  branches?: readonly { repo: string; branch: string; ahead: number; behind?: number; base?: string; author?: string; authorEmail?: string; at?: string; joined?: boolean }[];
  /** the person joined the whole ticket (pair programming; the owner keeps it). */
  joined?: boolean;
  /** the person took the ticket over: it is theirs, as if always assigned to them. */
  takenOver?: boolean;
  /** open pull requests that name the ticket. With branches still without one, the work is still going on (Running when mine). */
  prsOpen?: number;
}

/**
 */
export function priorityTone(priority: string, pos?: number, count?: number): Tone {
  if (pos !== undefined && count !== undefined && count > 0 && pos >= 0 && pos < count) {
    if (count === 1) return 'green';
    if (pos === 0) return 'red';
    if (pos === 1 && count >= 4) return 'yellow';
    return pos < count - 1 && pos <= Math.ceil((count - 1) / 2) ? 'green' : 'grey';
  }
  switch (priority.trim().toLowerCase()) {
    case 'highest':
    case 'blocker':
    case 'critical':
      return 'red';
    case 'high':
      return 'yellow';
    case 'medium':
    case 'major':
      return 'green';
    default:
      return 'grey';
  }
}

/** M6: where a priority sorts (smaller = more urgent), 0..1. By position when the list is known, else by name; no priority sorts after all. */
export function priorityRank(priority: string | undefined, pos?: number, count?: number): number {
  if (!priority) return 2;
  if (pos !== undefined && count !== undefined && count > 1 && pos >= 0 && pos < count) return pos / (count - 1);
  switch (priority.trim().toLowerCase()) {
    case 'highest':
    case 'blocker':
      return 0;
    case 'high':
    case 'critical':
      return 0.25;
    case 'medium':
    case 'major':
      return 0.5;
    case 'low':
    case 'minor':
      return 0.75;
    case 'lowest':
    case 'trivial':
      return 1;
    default:
      return 1.5;
  }
}

/**
 */
export interface RefineRule {
  mode: 'labels' | 'statuses';
  /** The label (labels mode) or the status (statuses mode) that says developers should refine it. */
  name: string;
}
export const DEFAULT_REFINE_RULE: RefineRule = { mode: 'labels', name: 'refine-by-devs' };

export const carriesRefineTag = (t: Pick<TicketInput, 'labels' | 'status'>, rule: RefineRule = DEFAULT_REFINE_RULE): boolean => {
  const want = rule.name.trim().toLowerCase();
  return rule.mode === 'statuses' ? t.status.trim().toLowerCase() === want : (t.labels ?? []).some((l) => l.trim().toLowerCase() === want);
};

export function classifyTicket(t: TicketInput, ctx: { now: number; me: string; meGh?: string; isMe?: (who: string | null | undefined) => boolean; refine?: RefineRule; ready?: RefineRule }): QueueState {
  const status = t.status.trim();
  const reporter = t.reporter ?? t.assignee ?? '';
  if (DONE_RE.test(status)) return make('backlog', t.assignee ?? reporter, 'done', { role: t.assignee ? 'assignee' : 'reporter' });
  const active = (t.branches ?? []).filter((b) => b.ahead > 0);
  const latest = [...active].sort((a, b) => Date.parse(b.at ?? '') - Date.parse(a.at ?? ''))[0];
  const meGh = (ctx.meGh ?? '').toLowerCase();
  const assignedToMe = ctx.me !== '' && t.assignee !== null && t.assignee.toLowerCase() === ctx.me.toLowerCase();
  const authors = active.map((b) => b.author?.toLowerCase()).filter((a): a is string => !!a);
  // Jira-to-GitHub matching: any identity of the person's signed-in accounts (login, profile name, e-mail) makes a commit theirs.
  const isMe = ctx.isMe ?? ((who: string | null | undefined) => meGh !== '' && (who ?? '').toLowerCase() === meGh);
  const mineByCommits = active.some((b) => isMe(b.author) || isMe(b.authorEmail));
  const othersOnly = authors.length > 0 && !mineByCommits;
  // A ticket the person TOOK OVER is theirs, whoever made its earlier commits (the usual takeover).
  const takenOver = t.takenOver === true && assignedToMe;
  const branchAuthor = takenOver ? undefined : !t.assignee || (assignedToMe && othersOnly) ? latest?.author : undefined;
  const mine = active.length > 0 ? mineByCommits || (assignedToMe && (!othersOnly || takenOver)) : assignedToMe;
  if (!mine && t.joined === true) {
    const owner = t.assignee ?? latest?.author ?? reporter;
    return make('ongoing', owner, `you joined it; ${owner} keeps it${active.length ? ` (${active.length} branch${active.length === 1 ? '' : 'es'} without a pull request)` : ''}`, { label: 'Joined', role: 'assignee' });
  }
  if (active.length > 0) {
    const where = `${active.map((b) => `${b.repo.replace(/^[^/]+\/(?=[^/]+\/[^/]+$)/, '')}:${b.branch} (+${b.ahead})`).join(', ')}${t.prsOpen ? `; ${t.prsOpen} pull request${t.prsOpen === 1 ? '' : 's'} open, ${active.length} branch${active.length === 1 ? '' : 'es'} still without one` : ''}`;
    const owner = branchAuthor ?? t.assignee ?? undefined;
    if (mine) return make('ongoing', owner ?? ctx.me, `your branch${active.length === 1 ? '' : 'es'} with changes: ${where}`, { label: 'In Progress' });
    return make('in-progress-other', owner ?? reporter, `picked up${owner ? ` by ${owner}` : ''}: branch${active.length === 1 ? '' : 'es'} with changes: ${where}${STARTED_RE.test(status) ? '' : ` (Jira still says ${status})`}`, { role: 'assignee' });
  }
  const started = STARTED_RE.test(status);
  if (mine && started) {
    return t.chat
      ? make('ongoing', t.assignee, `${status} in Jira, yours; its Dev chat is open`, { label: 'In Progress' })
      : make('ongoing', t.assignee, `${status} in Jira, yours; J.O.B.S has not started it (no Dev chat, no run)`, { label: 'Pending Start', tone: 'grey' });
  }
  // started by someone else (or with nobody assigned): watched, not in the Backlog.
  if (started) return make('in-progress-other', t.assignee ?? reporter, t.assignee ? `${status}, assigned to ${t.assignee}` : `${status}, nobody assigned`, { role: t.assignee ? 'assignee' : 'reporter' });
  // S4: a backlog ticket needs refinement when it carries the Refine by Devs tag (the PO's word); untagged = refined. (Before: new in the backlog and the checker had not run.)
  // (`refined` stays the person's own "Mark as refined" in Dev mode, or a checker run that found nothing: the checker's FINDINGS are advice and never put a ticket here.)
  if (!started && t.sprint !== true && t.refined !== true && carriesRefineTag(t, ctx.refine)) return make('needs-refinement', reporter, 'Refinement: the product owner asked the developers to refine it technically');
  // M6: a Backlog row shows Jira's own priority (name and colour) instead of "Backlog"; no priority, no pill change.
  const prio = (t.priority ?? '').trim();
  const over = prio ? { label: prio, tone: priorityTone(prio, t.priorityPos, t.priorityCount) } : {};
  // The PO's Backlog ready tag (a label, or a status in statuses mode) puts a backlog ticket under Ready, with its priority as in Backlog.
  if (t.sprint !== true && (t.ready === true || (ctx.ready && carriesRefineTag(t, ctx.ready)))) return make('backlog-ready', t.assignee ?? reporter, 'marked Backlog ready by the PO: refined and ready to pick up', { role: t.assignee ? 'assignee' : 'reporter', ...over });
  return make('backlog', t.assignee ?? reporter, started ? 'in progress, not yours' : prio ? `priority ${prio}` : 'everything else', { role: t.assignee ? 'assignee' : 'reporter', ...over });
}

// ------------------------------------------------------------------------------------------------------------------------ runs

/** What a dispatched agent does, and the single word the Running row shows while it works. */
/** `address`: the comments on my own pull request (its plan drafted, then carried out in the Dev chat).
 *  `fix`: the failing pipelines of my own pull request, fixed by the agent in the Dev chat. */
export type AgentKind = 'review' | 'refine' | 'check' | 'write' | 'test' | 'address' | 'fix' | 'merge' | 'touchup';
export const DISPATCH_WORD: Readonly<Record<AgentKind, string>> = { review: 'Reviewing', refine: 'Refining', check: 'Checking', write: 'Writing', test: 'Testing', address: 'Addressing', fix: 'Fixing', merge: 'Updating', touchup: 'Touching up' };
/** The pill on the Needs you row when that agent has finished and a human step is due. */
export const READY_LABEL: Readonly<Record<AgentKind, string>> = { review: 'Review ready', refine: 'Refine ready', check: 'Check ready', write: 'Draft ready', test: 'Tests ready', address: 'Plan ready', fix: 'Fix ready', merge: 'Update ready', touchup: 'Touch-up ready' };
/** A refinement run's pill at each of its stages (backlog/refineRun.ts REFINE_STAGE_PILL; kept here so the queue has no backlog import). */
const REFINE_PILL: Readonly<Record<string, string>> = { context: 'Gathering', investigate: 'Investigating', questions: 'Asking', draft: 'Drafting', approve: 'Approving', post: 'Posting' };
/** The ONE stage of ad-hoc work, before it is promoted to a ticket. */
export const ADHOC_STAGE = 'Development';
/** The stages of a ticket's pipeline, in order (the lifecycle bar in Focus draws these). Stage M (M-1): the milestones; + Self-Review. */
// Tests, Self-Review (the code and its tests), Checks (the criteria matched to what the tests proved).the criteria checklist is the end of Checks
export const PIPELINE_STAGES = ['Research', 'Planning', 'Development', 'Tests', 'Self-Review', 'Checks', 'Documentation', 'Commit & Push', 'PR'] as const;
/** the milestone a TAKEOVER run starts with (before Research): the previous owner's branch is checked out and brought up to date.
 *  Only a takeover run records it, so every other run keeps its own milestones. */
export const TAKEOVER_STAGE = 'Checkout & Pull' as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number] | typeof TAKEOVER_STAGE;

/** The pill a Running pipeline row shows for its current stage: the person sees at a glance what J.O.B.S is doing. */
export const STAGE_PILL: Readonly<Record<PipelineStage, string>> = {
  Research: 'Researching',
  Planning: 'Planning',
  Development: 'Developing',
  Tests: 'Testing',
  'Self-Review': 'Self-reviewing',
  Checks: 'Checking',
  Documentation: 'Documenting',
  'Commit & Push': 'Committing',
  PR: 'Opening PR',
  [TAKEOVER_STAGE]: 'Checking out',
};

/** The old stage names (before Stage M) and the words the person thinks in, each mapped to the milestone it now belongs to, so an old ledger record still renders. */
const STAGE_ALIAS: Readonly<Record<string, PipelineStage>> = {
  'checkout & pull': TAKEOVER_STAGE,
  'checkout-pull': TAKEOVER_STAGE,
  // before Stage M
  setup: 'Research',
  fetch: 'Research',
  worktree: 'Research',
  install: 'Research',
  refine: 'Planning',
  plan: 'Planning',
  write: 'Development',
  commit: 'Commit & Push',
  hooks: 'Commit & Push',
  checker: 'Checks',
  docs: 'Documentation',
  push: 'Commit & Push',
  fix: 'Checks',
  'fix round': 'Checks',
  // the milestone names, case-insensitively
  research: 'Research',
  planning: 'Planning',
  development: 'Development',
  'self-review': 'Self-Review',
  'self review': 'Self-Review',
  // Validation is the end of Checks
  validation: 'Checks',
  tests: 'Tests',
  checks: 'Checks',
  documentation: 'Documentation',
  'commit & push': 'Commit & Push',
  'commit and push': 'Commit & Push',
  pr: 'PR',
};

/** The milestone a stage name (old or new) belongs to, or undefined for an unknown or missing one. The Focus bar uses this to place an old record. */
export function milestoneOf(stage: string | undefined): PipelineStage | undefined {
  const t = (stage ?? '').trim();
  if (!t) return undefined;
  if ((PIPELINE_STAGES as readonly string[]).includes(t)) return t as PipelineStage;
  return STAGE_ALIAS[t.toLowerCase()];
}

/** The pill for a stage, or undefined for an unknown or missing stage (the row then keeps its usual label). */
export function stagePill(stage: string | undefined): string | undefined {
  const m = milestoneOf(stage);
  return m ? STAGE_PILL[m] : undefined;
}

export interface RunInput {
  /** The ticket key, when the run has one. */
  key?: string;
  /** A short id when it has no ticket (ad-hoc work). */
  id?: string;
  title: string;
  status: 'running' | 'waiting' | 'done' | 'failed';
  /** The human gate it waits at: `decision` (an approval), `hitl` (validate an output), or a future gate's name. */
  gate?: string;
  assignee?: string;
  repo?: string;
  /** ISO start time. */
  startedAt?: string;
  /** Ad-hoc work (no ticket yet). Its title is its chat's title and its only stage is "Development". */
  adhoc?: boolean;
  /** The title of the item's own chat (an ad-hoc run is named after it). */
  chat?: string;
  /** The stage the pipeline parsed, for a ticket run. */
  stage?: string;
  /** Pending approvals inside this item: a badge on the row (they never change its group on their own). */
  approvals?: number;
  /** A finished run's steps whose phases are still open and not confirmed (cockpit/stepDone.ts): the task is not done until they are. */
  unconfirmed?: readonly string[];
  /** B8d D4 (13.6): the person's own PR ("PR #n") names this ticket while its run waits at a gate: Needs you, Adopt / Keep the run. */
  outsidePr?: string;
  /** Carried over when ad-hoc work is promoted (see `promoteAndAssign`). */
  log?: string;
  branch?: string;
  decisions?: readonly string[];
  promotedFrom?: string;
  /** An agent the user dispatched on this item (`key`, or `repo` + `number` for a PR). `responded`: the person answered it, so the item leaves the queue. */
  dispatch?: { agent: AgentKind; finished?: boolean; responded?: boolean; number?: number; /** The person took it over in the chat. */ withYou?: boolean; /** 2.4.3: the in-depth review stopped at a step and waits for the person. */ stopped?: boolean };
  /**
   */
  chatWait?: { kind: 'question'; text: string } | { kind: 'idle'; /** The model said to slow down. */ limited?: true };
  /** An agent's own question (jobsAsk) waits on the person: the oldest one's text. Beats every other state of the item. */
  asking?: string;
  /** A running refinement's stage (backlog/refineRun.ts): its pill, never a Development stage. */
  refineStage?: string;
  /** A heavy command of the run (an end-to-end suite, a simulator) waits for this machine: what it waits for. */
  machineWait?: string;
}

/** The agents whose whole job runs in the ticket's chat: their chat ending its turn means the job waits on the person. */
export const CHAT_JOB_AGENTS: ReadonlySet<AgentKind> = new Set(['address', 'fix', 'touchup']);

/** The gate name of the standing question "uninstall the old install?" (handover/oldInstall.ts raises it; the cockpit answers it). */
export const OLD_INSTALL_GATE = 'old-install';

/** The gate step ids a pipeline run asks at (devagent/pipeline/gates.ts). */
const PIPELINE_GATE_IDS: ReadonlySet<string> = new Set(['planning', 'validation', 'docs', 'commit-push', 'git-commit', 'push', 'docs-commit', 'pr', 'repo', 'tests', 'dispute', 'self-review', 'steps-open', 'own-question']);

/** A run that is finished or failed has no queue state (null): it is history, not work. */
export function classifyRun(r: RunInput, ctx: { now: number; me: string }): QueueState | null {
  const who = r.assignee ?? ctx.me;
  const asks = r.chatWait?.kind === 'question' ? r.chatWait.text : undefined;
  if (r.asking && !r.dispatch?.responded && r.status !== 'failed') return make('needs-input', who, `waiting for your answer: ${r.asking}`);
  if (r.dispatch) {
    const d = r.dispatch;
    if (d.responded || r.status === 'failed') return null; // the person's response clears it
    if (asks) return make('chat-asks', who, `its chat asks you: ${asks}`);
    if (d.stopped) return make('agent-ready', who, `the ${d.agent === 'review' ? 'review' : 'agent'} stopped and waits for you`, { label: 'Stopped' });
    if (d.finished || r.status === 'done') return make('agent-ready', who, `${DISPATCH_WORD[d.agent].toLowerCase()} finished; a human step is due`, { label: READY_LABEL[d.agent] });
    // Taken over in the chat: the person drives it there; Running, theirs.
    if (r.chatWait?.kind === 'idle' && !d.withYou && CHAT_JOB_AGENTS.has(d.agent)) return make('chat-idle', who, `its chat ended its turn before the job was done (nothing was pushed): read it and tell the agent how to go on`, { label: r.chatWait.limited ? SLOWED : 'Needs you' });
    if (d.withYou) return make('dispatched', who, `you took it over in its chat: you and the agent are ${DISPATCH_WORD[d.agent].toLowerCase()} it there`, { label: 'With you' });
    // A refinement run shows its own stage
    if (d.agent === 'refine' && r.refineStage && REFINE_PILL[r.refineStage]) return make('dispatched', who, `the refinement is at ${r.refineStage}`, { label: REFINE_PILL[r.refineStage]! });
    // A review runs in the background: "In review".
    return make('dispatched', who, `an agent you dispatched is ${DISPATCH_WORD[d.agent].toLowerCase()}`, { label: d.agent === 'review' ? 'In review' : DISPATCH_WORD[d.agent] });
  }
  // A run is done only when every step's progress is done or confirmed: until then it waits on the person.
  if (r.status === 'done' && r.unconfirmed?.length) return make('needs-hitl', who, `finished with steps still open: ${r.unconfirmed.join(', ')}. Confirm them, or send the work back`, { label: 'Confirm steps' });
  // A finished run whose chat asks the person (work going on in its chat after delivery) is theirs again until they answer.
  if (asks && r.status !== 'failed' && (!r.gate || r.gate === 'stopped')) return make('chat-asks', who, `its chat asks you: ${asks}`);
  if (r.status === 'done' || r.status === 'failed') return null;
  if (r.status === 'running' && !r.gate && !r.adhoc && r.chatWait?.kind === 'idle' && r.chatWait.limited) return make('chat-idle', who, 'Copilot asked to slow down, so its chat stopped. Nothing is lost: it goes on where it was', { label: SLOWED });
  if (r.status === 'running' && !r.gate && !r.adhoc && r.chatWait?.kind === 'idle') return make('chat-idle', who, `the run is no longer working${r.stage ? ` (last at ${r.stage})` : ''} and its chat waits for you`);
  if (r.outsidePr && (r.status === 'waiting' || r.gate)) return make('needs-hitl', who, `${r.outsidePr} is open for this ticket while its run waits for you. Adopt it as the delivery, or keep the run`, { label: `Delivered outside the run: ${r.outsidePr}` });
  if (r.status === 'waiting' || r.gate) {
    const g = (r.gate ?? 'decision').trim().toLowerCase();
    if (g === 'decision') return make('needs-decision', who, 'J.O.B.S is waiting for your approval', { label: 'Needs input' });
    if (g === 'hitl') return make('needs-hitl', who, 'a human must validate an output');
    if (g === 'stopped') return make('needs-gate', who, `the run stopped${r.stage ? ` at ${r.stage}` : ''} and waits for you`, { label: 'Stopped' });
    if (g === 'promoted') return make('needs-gate', who, 'promoted from ad-hoc work: Resume runs its checks and documentation, then pushes it and opens its draft pull request, or leave it as created', { label: 'Promoted' });
    if (g === OLD_INSTALL_GATE) return make('needs-gate', who, 'the old J.O.B.S install is still installed beside this one', { label: 'Old install' });
    // An action with live consequences (an AWS change, an ITSM write) waits for the person's choice.
    if (g === 'live') return make('needs-gate', who, 'an agent wants to take an action with live consequences and needs your choice', { label: 'Live action' });
    // A pipeline question carries its step id as the gate (planning, validation, docs, commit-push, git-commit, push, pr, repo).
    // Its pill is "Needs input", the one tag of every question that waits on the person.
    if (PIPELINE_GATE_IDS.has(g)) return make('needs-gate', who, `J.O.B.S is waiting for your answer at: ${g}`, { label: 'Needs input' });
    return make('needs-gate', who, `J.O.B.S is waiting at: ${g}`, { label: `Needs ${g}` });
  }
  // The run waits for the machine (another run's end-to-end suite or simulator): Running, Queued, with what it waits behind
  if (r.machineWait && r.status === 'running' && !r.gate) return make('queued', who, `waiting for the machine: ${r.machineWait}`, { label: 'Queued' });
  if (r.adhoc && !r.key) return make('adhoc', who, 'ad-hoc work: J.O.B.S is working on it in its chat');
  const pill = stagePill(r.stage);
  return make('ongoing', who, pill ? `J.O.B.S is working on it: ${pill.toLowerCase()}` : 'J.O.B.S is working on it', { label: pill ?? 'Starting' });
}

/** The stage a run is at: ad-hoc work has the one stage; a ticket run has what the pipeline parsed (or none yet). */
export function stageOf(r: Pick<RunInput, 'adhoc' | 'key' | 'stage'>): string {
  if (r.adhoc && !r.key) return ADHOC_STAGE;
  return r.stage ?? '';
}

/**
 * Ad-hoc work promoted to a ticket AND assigned. The transition carries the full data (chat, log, branch, decisions) plus the ticket
 * reference; from then on it is an ordinary ticket run, "Ongoing" at the stage the pipeline parses (`stage`, else what it had).
 * The input is not changed.
 */
export function promoteAndAssign(run: RunInput, to: { key: string; assignee: string; stage?: string }): RunInput {
  const { adhoc: _adhoc, stage: oldStage, ...rest } = run;
  const stage = to.stage ?? (oldStage && oldStage !== ADHOC_STAGE ? oldStage : undefined);
  return { ...rest, key: to.key, assignee: to.assignee, promotedFrom: run.id ?? run.title, ...(stage ? { stage } : {}), ...(run.decisions ? { decisions: [...run.decisions] } : {}) };
}

/** A Jira lifecycle question (stage J) as the queue sees it. */
export interface DecisionInput {
  id: string;
  key: string;
  /** `owner/name#number`, as shown. */
  pr?: string;
  text: string;
  kind?: 'order-start' | 'offer-review' | 'decide-done' | PoDecisionKind;
  /** Epoch ms the question was raised. */
  at?: number;
  /** S0: the choices a PO decision offers (Dev's lifecycle orders have none: they are Yes / No). */
  options?: readonly DecisionOption[];
  /** S0: the options are checkboxes (several may be picked) instead of a single choice. */
  multi?: boolean;
  /** S0: a grouped question lists the items it applies to (each a checkbox). */
  appliesTo?: readonly string[];
}

/**
 * S0: the PO's decision kinds. They ride on the SAME decision type as Dev's lifecycle orders (single choice, or checkboxes), so the cockpit
 * and the chat treat them alike; they are Needs decision rows of the PO mode's tracker, never of Dev's queue (`buildQueue` skips them).
 */
export const PO_DECISION_KINDS = ['po-gap', 'po-grouped-gap', 'po-change', 'po-classify'] as const;
export type PoDecisionKind = (typeof PO_DECISION_KINDS)[number];
export const isPoDecisionKind = (k: string | undefined): k is PoDecisionKind => (PO_DECISION_KINDS as readonly string[]).includes(k ?? '');

export interface DecisionOption {
  id: string;
  label: string;
}

type OrderKind = Exclude<NonNullable<DecisionInput['kind']>, PoDecisionKind>;

/** a Jira lifecycle order's pill: an order, not a question (the same words as jira/lifecycle.ts `orderLabel`). */
export const ORDER_LABELS: Readonly<Record<OrderKind, string>> = { 'order-start': 'Move to In Progress', 'offer-review': 'Move to In Review', 'decide-done': 'Move to Done' };
const ORDER_REASON: Readonly<Record<OrderKind, string>> = {
  'order-start': 'your branch has commits; Jira still says not started',
  'offer-review': 'a pull request is open for this ticket; Jira is behind',
  'decide-done': 'the pull request was merged; Jira is behind',
};

// ------------------------------------------------------------------------------------------------------------------------ queue

/** `prgroup` (caveat 5): the open PRs of one ticket in several repos, drawn as one collapsible row (`cockpit/model.ts` `groupByTicket`). */
/** `branch` (2026-10-23): a ticket's branch with changes and no pull request yet, drawn inside the ticket's collapsed item. */
export type ItemKind = 'pr' | 'ticket' | 'run' | 'adhoc' | 'agent' | 'decision' | 'prgroup' | 'branch';

/** What an ITSM row is, for the focus (B2b) and the notification matching. */
export interface ItsmRef {
  number: string;
  table: string;
  sysId: string;
  phase: ItsmPhase;
  need?: ItsmNeed;
  /** The Jira counterpart this item owns. */
  jiraKey?: string;
  url?: string;
  /** The record's class ("Incident", "Application Remediation Task"): the command box's `type:` and the ITSM class chips. */
  className?: string;
  /** The assignment group's name: PO mode raises the record on the board mapped to it (`jobs.po.itsm`). */
  group?: string;
}

/** One row. The fields are short on purpose: the queue never wraps (key, meta, title, state each fit one line). */
/** The pill of a chat that stopped at the model's limit. */
export const SLOWED = 'Slowed down';

export interface QueueItem {
  id: string;
  kind: ItemKind;
  /** `#12`, `ABC-123`, or the run id. */
  key: string;
  /** `repo · person · age` (a ticket: `PROJECT · person · age`). */
  meta: string;
  title: string;
  /** The pill text. */
  state: string;
  stateId: StateId;
  group: Group;
  tone: Tone;
  /** The CSS custom property that draws the tone. */
  token: string;
  person: string;
  /** What the person is to the item (the header says "opened by" for a reporter). */
  personRole: PersonRole;
  reason: string;
  /** Hidden by an ignore pattern (shown greyed only when "Show N ignored" is on; not counted). */
  ignored: boolean;
  /** Only for a pull request: its repo and number; for a ticket: its key. */
  ref: { repo?: string; number?: number; key?: string };
  /** The stage of a running item (an ad-hoc item: "Development"). */
  stage?: string;
  /** The title of the item's own chat, when it has one. */
  chat?: string;
  /** Pending approvals inside the item (a badge on the row). */
  approvals?: number;
  /** M6: a ticket's Jira priority name (the Backlog pill text), kept for the detail view. */
  priority?: string;
  /** Caveat 5: a `prgroup` row's pull requests, most urgent first (the ticket's review agent row first when it has one). */
  children?: QueueItem[];
  /** a `prgroup` row's tags (one per state of its PRs, most pressing first) and dots (one per colour, most urgent first). */
  tags?: { stateId: StateId; label: string; tone: Tone; token: string; count: number }[];
  dots?: { tone: Tone; token: string; count: number }[];
  /** a `prgroup` row: the ticket's review agent row it took in (not drawn on its own). */
  reviewId?: string;
  /** a Re-review PR whose approval from you still stands: "Ignore re-review" can keep it approved. */
  keepsApproval?: boolean;
  /** The kind of agent an `agent` row is (review, refine, ...). */
  agent?: AgentKind;
  /** a ticket row: the repository of each of its branches with changes (and, beside its PRs, without a PR yet). */
  branchRepos?: string[];
  /** a PR row that carries a Jira lifecycle order (its id): "Move to In Review" (2026-10-27: an order, it was a question). */
  lifecycleId?: string;
  /** a ticket's collapsed item: the ticket's own row, which it stands for and does not draw as a child. */
  ticketRow?: QueueItem;
  /** a `branch` row the person joined (pair programming). */
  joined?: boolean;
  /** A `branch` row whose latest commit is the person's (any of their Jira or GitHub identities): nothing to join or take over. */
  mine?: boolean;
  /** An ITSM row (group `itsm`): the record it stands for. */
  itsm?: ItsmRef;
  /** The ticket is flagged in Jira (an impediment). */
  flagged?: boolean;
  /** A ticket row's Jira fields, for the command box (`Defect`, `type:Bug`, `label:`, `component:`, `team:`). */
  issueType?: string;
  labels?: readonly string[];
  components?: readonly string[];
  team?: { id: string; name: string } | null;
  /** a `branch` row: its repository, name, commits ahead, and who made the latest. */
  branch?: { repo: string; name: string; ahead: number; behind?: number; base?: string; author?: string; at?: string };
}

export function ageLabel(fromIso: string | undefined, now: number): string {
  const t = ms(fromIso);
  if (!Number.isFinite(t)) return '';
  const d = Math.max(0, now - t);
  if (d >= DAY_MS) return `${Math.floor(d / DAY_MS)} d`;
  if (d >= 3_600_000) return `${Math.floor(d / 3_600_000)} h`;
  return 'now';
}

const shortRepo = (repo: string): string => repo.replace(/^[A-Za-z0-9.-]+\.[A-Za-z0-9.-]+\/(?=[^/]+\/[^/]+$)/, '');
const meta = (...parts: (string | undefined)[]): string => parts.filter((p) => p !== undefined && p !== '').join(' · ');

export interface QueueData {
  now: number;
  /** The person: GitHub login, Jira user, and the other names their signed-in accounts gave (queue/identity.ts). */
  me: SelfIds;
  prs?: readonly PrInput[];
  tickets?: readonly TicketInput[];
  runs?: readonly RunInput[];
  /** The waiting Jira lifecycle questions (stage J's `life.items()`), each a Needs decision row. */
  decisions?: readonly DecisionInput[];
  /** `jobs.prs.ignore` and `jobs.tickets.ignore`. */
  ignore?: { prs?: readonly string[]; tickets?: readonly string[] };
  /** S4: what "needs refinement" follows (the PO lifecycle's Refine by Devs); default the label `refine-by-devs`. */
  refine?: RefineRule;
  /** The ticket keys (upper case) waiting their turn in a mass Jira action: drawn under Running, Queued. */
  queued?: readonly string[];
  /** What "Ready" follows (the PO lifecycle's Backlog ready: a label, or a status in statuses mode). Absent: no Ready group. */
  ready?: RefineRule;
  /** The ITSM records the account follows (itsm/read.ts) and J.O.B.S's link memory (itsm/links.ts). Absent: no ITSM group. */
  itsm?: { records: readonly ItsmRecord[]; links?: Readonly<Record<string, ItsmLink>> };
}

export interface Queue {
  items: QueueItem[];
  /** Ignored items (also in `items`, flagged), by kind. */
  ignoredCount: { prs: number; tickets: number };
  /** Needs you, counting only what is not ignored. */
  needsYou: number;
  counts: Record<Group, number>;
  /** Patterns that did not parse. */
  ignoreErrors: { list: 'prs' | 'tickets'; pattern: string; error: string }[];
  /** The ITSM state labels this build has no phase for (shown as themselves, neutral): the caller logs each once. */
  itsmUnknown: string[];
}

const GROUP_ORDER: Record<Group, number> = { itsm: -1, 'needs-you': 0, running: 1, watching: 2, ready: 3, backlog: 4 };
/** The states an off-board ticket is hidden in: the backlog's own, and someone else's work in progress. Yours always shows. */
const OFF_BACKLOG_STATES: ReadonlySet<StateId> = new Set<StateId>(['backlog', 'backlog-ready', 'needs-refinement', 'in-progress-other']);
const TONE_ORDER: Record<Tone, number> = { red: 0, yellow: 1, blue: 2, green: 3, grey: 4 };

function ageMsOf(item: { createdAt?: string }, now: number): number {
  const t = ms(item.createdAt);
  return Number.isFinite(t) ? now - t : 0;
}

/**
 * Classifies everything. Order of work: (1) ignore patterns decide what is hidden, EXCEPT a pending approval and a run J.O.B.S
 * started, which are never hidden; (2) every item gets its state; (3) the items sort by group, then red before the rest, then oldest first.
 */
export function buildQueue(data: QueueData): Queue {
  const now = data.now;
  const meGh = data.me.github ?? '';
  const meJira = data.me.jira ?? '';
  const isMe = selfMatcher(data.me);
  const prMatcher: IgnoreMatcher = ignoreMatcher(data.ignore?.prs ?? [], { me: meGh });
  const tkMatcher: IgnoreMatcher = ignoreMatcher(data.ignore?.tickets ?? [], { me: meJira });
  const prHeld = new Set((data.prs ?? []).filter((p) => meGh !== '' && (p.author ?? '').toLowerCase() === meGh.toLowerCase()).map((p) => prTicketKey(p.title, p.headRef)).filter((k): k is string => k !== undefined));
  const allClassified = (data.runs ?? [])
    .map((r) => ({ r, s: classifyRun(r, { now, me: meJira || meGh }) }))
    .filter((x): x is { r: RunInput; s: QueueState } => x.s !== null);
  const yieldsToPr = (x: { r: RunInput; s: QueueState }): boolean => !!x.r.key && !x.r.dispatch && prHeld.has(x.r.key.toUpperCase()) && x.s.group !== 'needs-you';
  const classified = allClassified.filter((x) => !yieldsToPr(x));
  const workingOn = new Map(allClassified.filter((x) => yieldsToPr(x) && x.r.status === 'running').map((x) => [x.r.key!.toUpperCase(), x.r] as const));
  const runKeys = new Set(classified.filter((x) => x.r.key && !(x.r.dispatch?.agent === 'review' && x.r.dispatch.number === undefined)).map((x) => x.r.key!.toUpperCase()));
  for (const d of data.decisions ?? []) runKeys.add(d.key.toUpperCase());
  const runPrs = new Set(classified.filter((x) => x.r.dispatch?.number !== undefined && x.r.repo).map((x) => `${x.r.repo}#${x.r.dispatch!.number}`));

  const prFilter = (p: PrInput): FilterItem => prFilterItem({ repo: p.repo, number: p.number, title: p.title, author: p.author, headRef: p.headRef ?? '', labels: p.labels ?? [], review: p.review, ci: p.ci, draft: p.draft });
  const prSplit = partitionIgnored((data.prs ?? []).filter((p) => !runPrs.has(`${p.repo}#${p.number}`)), prFilter, prMatcher, (p) => p.pendingApproval === true || p.startedByJobs === true);
  const prIgnored = new Set(prSplit.ignored);

  const prNamed = new Set(prSplit.kept.map((p) => prTicketKey(p.title, p.headRef)).filter((k): k is string => k !== undefined));
  const prsOf = (key: string): PrInput[] => prSplit.kept.filter((p) => prTicketKey(p.title, p.headRef) === key);
  const tail = (repo: string): string => repo.toLowerCase().split('/').slice(-2).join('/');
  const withoutPr = (t: TicketInput): TicketInput['branches'] => (t.branches ?? []).filter((b) => b.ahead > 0 && !prsOf(t.key.toUpperCase()).some((p) => tail(p.repo) === tail(b.repo) && (p.headRef ?? '') === b.branch));
  const stillOpen = new Set((data.tickets ?? []).filter((t) => prNamed.has(t.key.toUpperCase()) && (withoutPr(t)?.length ?? 0) > 0).map((t) => t.key.toUpperCase()));
  const tkItems = (data.tickets ?? [])
    .filter((t) => !runKeys.has(t.key.toUpperCase()) && (stillOpen.has(t.key.toUpperCase()) || (!prHeld.has(t.key.toUpperCase()) && !prNamed.has(t.key.toUpperCase()))))
    .map((t) => (stillOpen.has(t.key.toUpperCase()) ? { ...t, branches: withoutPr(t)!, prsOpen: prsOf(t.key.toUpperCase()).length } : t))
    // the Backlog is the board's planning view. A ticket that is not one of its rows (an Epic, a Saga, a story of another board)
    // shows only when it is the person's, or when one of the watched repositories has a branch for it with changes.
    .filter((t) => !(t.offBacklog && !(t.branches ?? []).some((b) => b.ahead > 0) && OFF_BACKLOG_STATES.has(classifyTicket(t, { now, me: meJira, meGh, isMe, ...(data.refine ? { refine: data.refine } : {}), ...(data.ready ? { ready: data.ready } : {}) }).id)));
  const tkFilter = (t: TicketInput): FilterItem => ticketFilterItem({ key: t.key, summary: t.summary, status: t.status, assignee: t.assignee, labels: t.labels ?? [], ...(t.components ? { components: t.components } : {}), ...(t.issuetype ? { type: t.issuetype } : {}), ...(t.team !== undefined ? { team: t.team } : {}) });
  const tkSplit = partitionIgnored(tkItems, tkFilter, tkMatcher, (t) => t.pendingApproval === true);
  const tkIgnored = new Set(tkSplit.ignored);

  const items: (QueueItem & { sortAge: number; sortPriority: number; sortBoard: number })[] = [];
  const queuedKeys = new Set((data.queued ?? []).map((k) => k.toUpperCase()));
  const push = (base: Omit<QueueItem, 'state' | 'stateId' | 'group' | 'tone' | 'token' | 'person' | 'personRole' | 'reason'> & { sortAge: number; sortPriority?: number; sortBoard?: number }, given: QueueState): void => {
    // A ticket waiting its turn in a mass Jira action is Running, Queued (a run of it that already works keeps its own state)
    const qk = base.kind === 'ticket' || base.kind === 'prgroup' ? base.ref.key?.toUpperCase() : undefined;
    const s = qk && queuedKeys.has(qk) && given.group !== 'running' ? make('queued', given.person, 'waiting its turn: a mass Jira action sends one ticket every few seconds, so Jira never rate-limits', { role: given.personRole }) : given;
    items.push({ sortPriority: 2, sortBoard: Number.MAX_SAFE_INTEGER, ...base, state: s.label, stateId: s.id, group: s.group, tone: s.tone, token: TONE_TOKEN[s.tone], person: s.person, personRole: s.personRole, reason: s.reason });
  };

  const prTail = (repo: string): string => repo.toLowerCase().split('/').slice(-2).join('/');
  const reviewOrders = (data.decisions ?? []).filter((d) => d.kind === 'offer-review' && d.pr);
  const firstOfTicket = new Map<string, NonNullable<typeof data.decisions>[number]>();
  for (const d of [...reviewOrders].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) if (!firstOfTicket.has(d.key.toUpperCase())) firstOfTicket.set(d.key.toUpperCase(), d);
  const offers = new Map([...firstOfTicket.values()].map((d) => [d.pr!.toLowerCase(), d] as const));
  const offered = new Set<string>(reviewOrders.filter((d) => firstOfTicket.get(d.key.toUpperCase()) !== d).map((d) => d.id));
  for (const p of data.prs ?? []) {
    if (runPrs.has(`${p.repo}#${p.number}`)) continue; // an agent the user dispatched on it: the Running / ready row stands for it
    const offer = offers.get(`${prTail(p.repo)}#${p.number}`);
    if (offer) offered.add(offer.id);
    const heldKey = prTicketKey(p.title, p.headRef)?.toUpperCase();
    const working = heldKey && meGh !== '' && (p.author ?? '').toLowerCase() === meGh.toLowerCase() ? workingOn.get(heldKey) : undefined;
    const base = working ? make('dispatched', meGh, `J.O.B.S is working on ${heldKey}${stageOf(working) ? ` (${stageOf(working)})` : ''}; it asks you when it needs you`, { label: stageOf(working) || 'Working' }) : classifyPr(p, { now, me: meGh });
    const ready = !working && offer !== undefined && readyForReview(p);
    const s = ready ? make('ready-for-review', meGh, offer.text) : base;
    const created = p.createdAt ?? (p.ageDays !== undefined ? new Date(now - p.ageDays * DAY_MS).toISOString() : undefined);
    push(
      { id: `${p.repo}#${p.number}`, kind: 'pr', key: `#${p.number}`, meta: meta(shortRepo(p.repo), s.person, ageLabel(created, now)), title: p.title, ignored: prIgnored.has(p), ref: { repo: p.repo, number: p.number, ...(offer ? { key: offer.key } : {}) }, sortAge: ageMsOf({ createdAt: created }, now), ...(s.id === 're-review' && p.myApproved ? { keepsApproval: true } : {}), ...(ready ? { lifecycleId: offer!.id } : {}) },
      s,
    );
  }
  tkItems.forEach((t, boardIndex) => {
    const s = classifyTicket(t, { now, me: meJira, meGh, isMe, ...(data.refine ? { refine: data.refine } : {}), ...(data.ready ? { ready: data.ready } : {}) });
    const branchRepos = (t.branches ?? []).filter((b) => b.ahead > 0).map((b) => b.repo);
    const repos = new Set(branchRepos).size;
    push(
      { id: t.key, kind: 'ticket', key: t.key, ...((t as { flagged?: boolean }).flagged ? { flagged: true } : {}), meta: meta(t.key.replace(/-\d+$/, ''), s.person, repos > 1 ? `${repos} repos` : undefined, ageLabel(t.created, now)), title: t.summary, ignored: tkIgnored.has(t), ref: { key: t.key }, ...(t.issuetype ? { issueType: t.issuetype } : {}), ...(t.labels?.length ? { labels: t.labels } : {}), ...(t.components?.length ? { components: t.components } : {}), ...(t.team !== undefined ? { team: t.team } : {}), ...(branchRepos.length ? { branchRepos } : {}), ...(t.priority ? { priority: t.priority } : {}), sortAge: ageMsOf({ createdAt: t.created }, now), sortPriority: priorityRank(t.priority, t.priorityPos, t.priorityCount), sortBoard: boardIndex },
      s,
    );
    for (const b of (t.branches ?? []).filter((x) => x.ahead > 0)) {
      const who = b.author ?? s.person;
      const own = isMe(b.author) || isMe(b.authorEmail);
      push(
        {
          id: `branch:${b.repo}#${b.branch}`,
          kind: 'branch',
          key: b.branch,
          meta: meta(shortRepo(b.repo), who, ageLabel(b.at, now)),
          title: `${t.key} · no pull request yet`,
          ignored: tkIgnored.has(t),
          ref: { key: t.key, repo: b.repo },
          ...(own ? { mine: true } : b.joined || t.joined ? { joined: true } : {}),
          branch: { repo: b.repo, name: b.branch, ahead: b.ahead, ...(b.behind !== undefined ? { behind: b.behind } : {}), ...(b.base ? { base: b.base } : {}), ...(b.author ? { author: b.author } : {}), ...(b.at ? { at: b.at } : {}) },
          sortAge: ageMsOf({ createdAt: b.at }, now),
        },
        // A joined branch (or a branch of a joined ticket) is Running, "Joined", until its owner opens its pull request. The person's own branch never is.
        !own && (b.joined || t.joined)
          ? make('ongoing', who, `you joined ${b.branch}; ${who} keeps it, until its pull request is opened`, { label: 'Joined', role: 'assignee' })
          : { ...s, person: who, reason: `${b.branch} in ${shortRepo(b.repo)}: ${b.ahead} commit${b.ahead === 1 ? '' : 's'} beyond its default branch${b.author ? `, the latest by ${b.author}` : ''}; no pull request yet` },
      );
    }
  });
  for (const { r, s } of classified) {
    const adhoc = r.adhoc === true && !r.key;
    const isPr = r.dispatch?.number !== undefined;
    const id = r.key ?? r.id ?? r.title;
    const key = isPr ? `#${r.dispatch!.number}` : (r.key ?? r.id ?? 'run');
    const kind: ItemKind = r.dispatch ? 'agent' : adhoc ? 'adhoc' : 'run';
    const stage = stageOf(r);
    push(
      {
        id: isPr ? `${r.repo}#${r.dispatch!.number}` : id,
        kind,
        key,
        meta: meta(r.repo ? shortRepo(r.repo) : r.key?.replace(/-\d+$/, ''), s.person, ageLabel(r.startedAt, now)),
        title: adhoc ? (r.chat ?? r.title) : r.title,
        ignored: false,
        ref: isPr ? { repo: r.repo!, number: r.dispatch!.number! } : r.key ? { key: r.key } : {},
        ...(stage ? { stage } : {}),
        ...(r.chat ? { chat: r.chat } : {}),
        ...(r.approvals ? { approvals: r.approvals } : {}),
        ...(r.dispatch ? { agent: r.dispatch.agent } : {}),
        sortAge: ageMsOf({ createdAt: r.startedAt }, now),
      },
      s,
    );
  }
  for (const d of data.decisions ?? []) {
    if (offered.has(d.id)) continue; // the PR's own row carries it
    if (isPoDecisionKind(d.kind)) continue; // S0: a PO decision belongs to PO mode's tracker, not to Dev's queue
    const kind: OrderKind = (d.kind as OrderKind | undefined) ?? 'offer-review';
    const s = make('needs-decision', meJira || meGh, ORDER_REASON[kind], { label: ORDER_LABELS[kind] });
    const at = d.at !== undefined ? new Date(d.at).toISOString() : undefined;
    push({ id: d.id, kind: 'decision', key: d.key, meta: meta(d.key.replace(/-\d+$/, ''), d.pr ? shortRepo(d.pr) : undefined, ageLabel(at, now)), title: d.text, ignored: false, ref: { key: d.key }, sortAge: ageMsOf({ createdAt: at }, now) }, s);
  }

  const itsmUnknown: string[] = [];
  const itsmLive = (data.itsm?.records ?? []).filter((r) => stateKind(r.state.label || r.state.value) !== 'closed');
  if (itsmLive.length > 0) {
    const links = data.itsm?.links ?? {};
    const claimed = resolveCounterparts(itsmLive.map((r) => r.number), links, data.tickets ?? []);
    // One Jira ticket stands for ONE ITSM item: when two name the same one, the lower number keeps it.
    const ownerOf = new Map<string, string>();
    for (const n of [...claimed.keys()].sort()) if (!ownerOf.has(claimed.get(n)!)) ownerOf.set(claimed.get(n)!, n);
    const prKeyById = new Map<string, string | undefined>((data.prs ?? []).map((p) => [`${p.repo}#${p.number}`, prTicketKey(p.title, p.headRef)]));
    const jiraOf = (i: QueueItem): string | undefined => {
      if (i.kind === 'pr' || (i.kind === 'agent' && i.ref.number !== undefined)) return prKeyById.get(i.id);
      if (i.kind === 'ticket' || i.kind === 'branch' || i.kind === 'run' || i.kind === 'agent') return i.ref.key?.toUpperCase();
      return undefined;
    };
    const taken = new Map<string, QueueItem[]>();
    const runKeysSeen = new Set<string>();
    for (let n = items.length - 1; n >= 0; n--) {
      const k = jiraOf(items[n]!);
      if (!k || !ownerOf.has(k)) continue;
      const [gone] = items.splice(n, 1);
      if (gone!.kind === 'run' || gone!.kind === 'agent' || gone!.kind === 'adhoc') runKeysSeen.add(k);
      taken.set(k, [gone!, ...(taken.get(k) ?? [])]);
    }
    for (const r of data.runs ?? []) if (r.key && ownerOf.has(r.key.toUpperCase())) runKeysSeen.add(r.key.toUpperCase());
    const orderOf = new Map<string, DecisionInput>();
    for (const d of [...(data.decisions ?? [])].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) {
      if (isPoDecisionKind(d.kind)) continue;
      const owner = ownerOf.get(d.key.toUpperCase());
      if (owner && !orderOf.has(owner)) orderOf.set(owner, d);
    }
    const foldedOrderIds = new Set([...(data.decisions ?? [])].filter((d) => !isPoDecisionKind(d.kind) && ownerOf.has(d.key.toUpperCase())).map((d) => d.id));
    for (let n = items.length - 1; n >= 0; n--) if (items[n]!.kind === 'decision' && foldedOrderIds.has(items[n]!.id)) items.splice(n, 1);
    const tkByKey = new Map((data.tickets ?? []).map((t) => [t.key.toUpperCase(), t] as const));
    for (const rec of itsmLive.sort((a, b) => a.number.localeCompare(b.number))) {
      const num = rec.number.toUpperCase();
      const jira = claimed.get(num) && ownerOf.get(claimed.get(num)!) === num ? claimed.get(num) : undefined;
      const kids = jira ? (taken.get(jira) ?? []).filter((k) => (k.kind === 'pr' || k.kind === 'branch') && !k.ignored) : [];
      const prKids = kids.filter((k) => k.kind === 'pr');
      const repos = new Set(kids.map((k) => (k.ref.repo ?? '').toLowerCase().split('/').slice(-2).join('/')).filter(Boolean));
      const cp: Counterpart | undefined = jira ? { key: jira, ...(tkByKey.get(jira)?.status ? { status: tkByKey.get(jira)!.status } : {}), runStarted: runKeysSeen.has(jira), prs: prKids.map((k) => ({ label: k.state, stateId: k.stateId })), repos: repos.size } : undefined;
      const link = links[num];
      const c = classifyItsm(rec, { now, ...(link ? { link } : {}), ...(cp ? { counterpart: cp } : {}) });
      if (c.phase === 'closed') continue;
      if (c.unknownState && !itsmUnknown.includes(c.unknownState)) itsmUnknown.push(c.unknownState);
      const order = c.phase === 'resolved' || c.phase === 'unknown' ? undefined : orderOf.get(num);
      const orderKind: OrderKind | undefined = order ? ((order.kind as OrderKind | undefined) ?? 'offer-review') : undefined;
      if (order && orderKind) {
        c.label = `Needs ${ORDER_LABELS[orderKind].charAt(0).toLowerCase()}${ORDER_LABELS[orderKind].slice(1)}`;
        c.reason = ORDER_REASON[orderKind];
      }
      const hidden = tkMatcher.matches(ticketFilterItem({ key: rec.number, summary: rec.shortDescription, status: rec.state.label, assignee: rec.assignee?.name ?? null, type: rec.className }));
      const left = c.sla?.msLeft;
      const tags: NonNullable<QueueItem['tags']> = [];
      for (const k of kids) {
        const t = tags.find((x) => x.stateId === k.stateId && x.label === k.state);
        if (t) t.count++;
        else tags.push({ stateId: k.stateId, label: k.state, tone: k.tone, token: k.token, count: 1 });
      }
      const grouped = kids.length >= 2;
      items.push({
        id: `itsm:${rec.number}`,
        kind: grouped ? 'prgroup' : 'ticket',
        key: rec.number,
        meta: itsmMeta(rec, c, cp),
        title: rec.shortDescription,
        state: c.label,
        stateId: 'itsm',
        group: 'itsm',
        ...(order ? { lifecycleId: order.id } : {}),
        tone: c.tone,
        token: TONE_TOKEN[c.tone],
        person: c.person,
        personRole: 'assignee',
        reason: c.reason,
        ignored: hidden,
        ref: { key: jira ?? rec.number },
        itsm: { number: rec.number, table: rec.table, sysId: rec.sysId, phase: c.phase, ...(c.need ? { need: c.need } : {}), ...(jira ? { jiraKey: jira } : {}), ...(rec.url ? { url: rec.url } : {}), ...(rec.className ? { className: rec.className } : {}), ...(rec.group?.name ? { group: rec.group.name } : {}) },
        ...(grouped ? { children: kids, tags, dots: [{ tone: c.tone, token: TONE_TOKEN[c.tone], count: 1 }] } : {}),
        sortAge: left === undefined ? -1e15 : -left,
        sortPriority: 2,
        sortBoard: Number.MAX_SAFE_INTEGER,
      });
    }
  }

  // Backlog rows go by Jira priority (highest first), then by the board's own order (M6); every other group keeps red first, then oldest first.
  items.sort(
    (a, b) =>
      Number(a.ignored) - Number(b.ignored) ||
      GROUP_ORDER[a.group] - GROUP_ORDER[b.group] ||
      (a.group === b.group && (a.group === 'backlog' || a.group === 'ready') ? a.sortPriority - b.sortPriority || a.sortBoard - b.sortBoard : 0) ||
      TONE_ORDER[a.tone] - TONE_ORDER[b.tone] ||
      b.sortAge - a.sortAge ||
      a.id.localeCompare(b.id),
  );
  const counts: Record<Group, number> = { itsm: 0, 'needs-you': 0, running: 0, watching: 0, ready: 0, backlog: 0 };
  for (const i of items) if (!i.ignored) counts[i.group]++;
  const out = items.map(({ sortAge: _a, sortPriority: _p, sortBoard: _b, ...rest }) => rest);
  return {
    items: out,
    ignoredCount: { prs: prSplit.ignored.length, tickets: tkSplit.ignored.length },
    needsYou: counts['needs-you'],
    counts,
    ignoreErrors: [...prMatcher.errors.map((e) => ({ list: 'prs' as const, ...e })), ...tkMatcher.errors.map((e) => ({ list: 'tickets' as const, ...e }))],
    itsmUnknown,
  };
}

/** The ticket key an open pull request names: its title first, then its branch (`feature/ABC-12-...`). `TASK-0000` is the placeholder, never a key. */
export function prTicketKey(title: string, headRef: string | undefined): string | undefined {
  for (const text of [title, headRef ?? '']) {
    const [key] = keysInText(text);
    if (key) return key;
  }
  return undefined;
}

/** How many of `prs` / `tickets` a pattern list would hide (for the Settings preview). Exemptions apply as in `buildQueue`. */
/** Said under the preview when a `team:` pattern cannot apply to any loaded ticket (so it hides nothing, by design). */
export const TEAM_UNKNOWN_NOTE =
  'No loaded ticket carries a Jira Team yet, so the team: patterns hide nothing: either this Jira has no Team field, or the tickets were read before J.O.B.S read teams (refresh the Tickets page).';

export function previewIgnored(kind: 'prs' | 'tickets', patterns: readonly string[], items: { prs?: readonly PrInput[]; tickets?: readonly TicketInput[] }, me: string): { count: number; errors: { pattern: string; error: string }[]; notes?: string[] } {
  const matcher = ignoreMatcher(patterns, { me });
  if (kind === 'prs') {
    const r = partitionIgnored(items.prs ?? [], (p) => prFilterItem({ repo: p.repo, number: p.number, title: p.title, author: p.author, headRef: p.headRef ?? '', labels: p.labels ?? [], review: p.review, ci: p.ci, draft: p.draft }), matcher, (p) => p.pendingApproval === true || p.startedByJobs === true);
    return { count: r.ignored.length, errors: matcher.errors };
  }
  const r = partitionIgnored(items.tickets ?? [], (t) => ticketFilterItem({ key: t.key, summary: t.summary, status: t.status, assignee: t.assignee, labels: t.labels ?? [], ...(t.components ? { components: t.components } : {}), ...(t.issuetype ? { type: t.issuetype } : {}), ...(t.team !== undefined ? { team: t.team } : {}) }), matcher, (t) => t.pendingApproval === true);
  const tickets = items.tickets ?? [];
  const teamUnknown = tickets.length > 0 && tickets.every((t) => t.team === undefined) && patterns.some((p) => /(^|[\s!(&|])teams?:/i.test(p));
  return { count: r.ignored.length, errors: matcher.errors, ...(teamUnknown ? { notes: [TEAM_UNKNOWN_NOTE] } : {}) };
}

/** One-click suggestions for the Settings page; never applied on their own. */
export const IGNORE_SUGGESTIONS: { list: 'prs'; label: string; pattern: string }[] = [
  { list: 'prs', label: 'Dependabot', pattern: 'author:dependabot[bot] || branch:dependabot/*' },
  { list: 'prs', label: 'Renovate', pattern: 'author:renovate[bot] || branch:renovate/*' },
];
