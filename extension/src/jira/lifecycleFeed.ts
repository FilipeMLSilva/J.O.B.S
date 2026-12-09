// The glue between the poll and the lifecycle (stage J, M4), pure of the editor: the Inbox feed's open pull requests and its "merged"
// events become `pullRequestSeen` (an offer) and `pullRequestMerged` (a decision), and the Dev pipeline's PR delivery becomes the
// move to In Review. Only tickets assigned to the signed-in user are touched, a ticket key must be in the PR's branch or title, and
// a Jira failure is traced and never breaks the poll or a delivery.

import { acceptanceLines, ticketKeyOfPr, type PrRef, type TicketLifecycle } from './lifecycle.js';
import type { JiraReadPort } from './types.js';
import { readIssue } from '../live/issueShape.js';
import { itsmLifecycleHooks, type ItsmLifecycleHooks } from '../itsm/lifecycleHub.js';

/** What the feed's open PR snapshot gives (`inbox/feedTypes.ts PrSnap`, only the fields used). */
export interface OpenPr {
  /** `host/owner/name#number` */
  key: string;
  /** `[host/]owner/name` */
  repo: string;
  number: number;
  title: string;
  url: string;
  headRef?: string;
  /** the head commit, so a PR is weighed again after a new commit ("Not now" holds until the next change). */
  headSha?: string;
  mine: boolean;
  /** out of draft, pipelines green, nothing blocking (`queue/states.ts readyForReview`). Absent: not known, so not weighed. */
  ready?: boolean;
}

/** A feed event (`inbox/feedTypes.ts FeedEvent`, only the fields used). */
export interface PrEvent {
  kind: 'pr' | 'ticket';
  item: string;
  type: string;
  title: string;
  url: string;
}

export interface LifecycleFeedDeps {
  life: TicketLifecycle;
  jira: JiraReadPort;
  /** The merge commit of a merged PR (`GET /repos/o/r/pulls/N` -> `merge_commit_sha`), or undefined when it cannot be read. */
  mergeSha: (repo: string, number: number) => Promise<string | undefined>;
  trace: (line: string) => void;
  runId?: () => string;
  /** The ITSM lifecycle's hooks (default: the cockpit's, from itsm/lifecycleHub.ts). */
  itsm?: () => ItsmLifecycleHooks | undefined;
}

/** `[host/]owner/name` -> `owner/name`. */
export const shortRepo = (repo: string): string => repo.split('/').slice(-2).join('/');

/** `host/owner/name#12` -> its repo and number. */
export function parsePrItem(item: string): { repo: string; number: number } | undefined {
  const m = /^(.+)#(\d+)$/.exec(item.trim());
  return m ? { repo: m[1]!, number: Number(m[2]) } : undefined;
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class LifecycleFeed {
  private myLogin: string | undefined;
  /** PRs already weighed this session at this head, so a poll does not read Jira again for them. */
  private readonly weighed = new Set<string>();

  constructor(private readonly d: LifecycleFeedDeps) {}

  private runId(): string {
    return this.d.runId?.() ?? `lc-${Date.now()}`;
  }

  private async isMine(key: string): Promise<boolean> {
    try {
      this.myLogin ??= (await this.d.jira.myself()).name;
      const issue = await this.d.jira.issue(key, ['assignee']);
      const f = (issue.fields && typeof issue.fields === 'object' ? issue.fields : {}) as Record<string, unknown>;
      const a = (f.assignee && typeof f.assignee === 'object' ? f.assignee : {}) as Record<string, unknown>;
      return typeof a.name === 'string' && a.name.toLowerCase() === this.myLogin.toLowerCase();
    } catch (err) {
      this.d.trace(`[jobs-jira] could not tell whose ${key} is: ${msg(err)}`);
      return false;
    }
  }

  /**
   */
  async onView(prs: readonly OpenPr[]): Promise<void> {
    if (!this.d.jira.baseUrl()) return; // Jira is not set up: nothing to follow
    try {
      const cleared = await this.d.life.settle();
      if (cleared > 0) this.d.trace(`[jobs-jira] ${cleared} order(s) cleared: Jira is there now`);
    } catch (err) {
      this.d.trace(`[jobs-jira] the orders could not be weighed: ${msg(err)}`);
    }
    for (const pr of prs) {
      if (!pr.mine || pr.ready !== true) continue;
      const key = ticketKeyOfPr(pr.headRef, pr.title);
      if (!key) continue;
      const seen = `${pr.key}@${key}@${pr.headSha ?? ''}`;
      if (this.weighed.has(seen)) continue;
      this.weighed.add(seen);
      try {
        if (!(await this.isMine(key))) continue;
        const ref: PrRef = { repo: shortRepo(pr.repo), number: pr.number, url: pr.url, title: pr.title };
        const out = await this.d.life.pullRequestSeen(key, ref, this.runId(), pr.headSha);
        if (out.status === 'error') {
          this.weighed.delete(seen); // try again next poll
          this.d.trace(`[jobs-jira] ${out.message}`);
        }
      } catch (err) {
        this.weighed.delete(seen);
        this.d.trace(`[jobs-jira] ${pr.key}: ${msg(err)}`);
      }
    }
  }

  /** New events: a merged PR that links a ticket of yours becomes a "Done + note" decision. */
  async onEvents(events: readonly PrEvent[]): Promise<void> {
    if (!this.d.jira.baseUrl()) return;
    for (const e of events) {
      if (e.kind !== 'pr' || e.type !== 'merged') continue;
      const parsed = parsePrItem(e.item);
      const key = ticketKeyOfPr(undefined, e.title);
      if (!parsed || !key) continue;
      try {
        if (!(await this.isMine(key))) continue;
        const sha = await this.d.mergeSha(parsed.repo, parsed.number).catch(() => undefined);
        const issue = await this.d.jira.issue(key, ['summary', 'description']);
        const view = readIssue(issue);
        // A ticket J.O.B.S made for an ITSM ticket is the ITSM lifecycle's: the What-and-Why report waits for approval instead of "Move to Done".
        if (await (this.d.itsm ?? itsmLifecycleHooks)()?.merged(key, { repo: shortRepo(parsed.repo), number: parsed.number, ...(e.url ? { url: e.url } : {}), title: e.title, ...(sha ? { sha } : {}) })) continue;
        const out = await this.d.life.pullRequestMerged(key, { repo: shortRepo(parsed.repo), number: parsed.number, url: e.url, title: e.title }, sha, { summary: view.summary, acceptance: acceptanceLines(view.description) }, this.runId());
        if (out.status === 'error') this.d.trace(`[jobs-jira] ${out.message}`);
      } catch (err) {
        this.d.trace(`[jobs-jira] ${e.item}: ${msg(err)}`);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------- the Dev pipeline's PR

/** What `devagent/pipeline/publish.ts` asks of the lifecycle; the adapter below is the only implementation. */
export interface PublishLifecycle {
  /** One sentence for the PR approval, or undefined when Jira is not configured. */
  approvalLine(key: string): string | undefined;
  /** The fix is committed and pushed to its branch (before the pull request): "fix ready" for an ITSM ticket's progress. Never throws. */
  pushed?(key: string, branch: string): Promise<void>;
  /** After the PR was opened or reused: move the ticket. A short note for the submission, or undefined. Never throws. */
  opened(key: string, pr: { repo: string; url: string; title: string }): Promise<string | undefined>;
}

export function publishLifecycle(life: TicketLifecycle, jira: Pick<JiraReadPort, 'baseUrl'>, trace: (line: string) => void, runId: () => string = () => `lc-${Date.now()}`, itsm: () => ItsmLifecycleHooks | undefined = itsmLifecycleHooks): PublishLifecycle {
  return {
    approvalLine: (key) => (jira.baseUrl() ? life.reviewApprovalLine(key) : undefined),
    pushed: async (key, branch) => {
      try {
        await itsm()?.milestone(key, 'fix-ready', { branch });
      } catch (err) {
        trace(`[jobs-itsm] the progress note for ${key} could not be offered: ${msg(err)}`);
      }
    },
    opened: async (key, pr) => {
      if (!jira.baseUrl()) return undefined;
      const number = Number(/\/pull\/(\d+)/.exec(pr.url)?.[1] ?? NaN);
      if (!Number.isInteger(number)) return undefined;
      try {
        // The ITSM ticket this Jira ticket belongs to (if any) gets its progress note: a pull request is open.
        await itsm()?.milestone(key, 'pr-opened', { url: pr.url, title: pr.title }).catch((err: unknown) => trace(`[jobs-itsm] the progress note for ${key} could not be offered: ${msg(err)}`));
        // the pull request opened as a draft; the ticket moves once it is green and ready for review.
        const out = await life.pullRequestOpenedByJobs(key, { repo: shortRepo(pr.repo), number, url: pr.url, title: pr.title }, runId());
        trace(`[jobs-jira] ${out.message}`);
        return out.message;
      } catch (err) {
        trace(`[jobs-jira] could not record ${key}'s pull request: ${msg(err)}`);
        return `the Jira follow-up could not be recorded: ${msg(err)}`;
      }
    },
  };
}
