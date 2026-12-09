// Production CodingAgent: GitHub Copilot Coding Agent driven through `gh`
// only (the design notes / the design notes: assign an issue, poll, a PR
// opens). `assign` creates an issue assigned to `@copilot`; `poll` reports
// the linked PR once one exists. A `pr_opened` here is a *claim* — the Rust
// pipeline re-derives everything from git (git.ts) before trusting it.

import { parseRepoRef } from '../repoRef.js';
import { SUGGESTED_ACTORS_QUERY, assertBranch, assertRepo } from './allowList.js';
import { assertRunId, markWrite } from '../provenance/marker.js';
import type { AgentPollResult, CodingAgentPort, CommandRunner, PlanDto, Sleeper, StopCheck, TicketDto } from './ports.js';

const HANDLE_RE = /^((?:[A-Za-z0-9.-]+(?::\d+)?\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;

export function buildIssueBody(ticket: TicketDto, plan: PlanDto): string {
  const milestones = plan.milestones.map((m, i) => `${i + 1}. ${m.name} — ${m.breakpoint}`).join('\n');
  const files = plan.planned_files.length > 0 ? plan.planned_files.map((f) => `- \`${f}\``).join('\n') : '- (none named)';
  return [
    `Ticket: ${ticket.id}`,
    '',
    ticket.description,
    '',
    '## Plan',
    milestones,
    '',
    '## Files expected to change',
    files,
    '',
    'Open a pull request for review. Do not merge it.',
  ].join('\n');
}

/** The prefix the Rust decision gate recognises (`NO_CODING_AGENT_PREFIX`): a run that fails at assign with this
 * message goes straight to the "Use the local developer agent" decision, with no retry. */
export const NO_CODING_AGENT_PREFIX = 'no coding agent: ';

export const DEFAULT_PROBE_TTL_MS = 60 * 60 * 1000;

/** What one probe found for one `host/owner/repo`, recorded with when it was taken. */
export interface ProbeRecord {
  hasCopilot: boolean;
  at: number;
}

/** Where probe answers are kept so a second ticket does not ask again within the expiry. */
export interface ProbeStore {
  get(key: string): ProbeRecord | undefined;
  set(key: string, record: ProbeRecord): void;
}

export class MemoryProbeStore implements ProbeStore {
  private readonly records = new Map<string, ProbeRecord>();
  get(key: string): ProbeRecord | undefined {
    return this.records.get(key);
  }
  set(key: string, record: ProbeRecord): void {
    this.records.set(key, record);
  }
}

interface ActorsJson {
  data?: { repository?: { suggestedActors?: { nodes?: { login?: string }[] } } };
}

/** J1: asks the host who can be assigned an issue (`suggestedActors(capabilities:[CAN_BE_ASSIGNED])`) and records
 * whether a `copilot` actor is among them. On the work GitHub Enterprise host there is none, so the hosted coding
 * agent cannot run for any repository there. Read-only; the answer expires so a later change of plan is noticed. */
export class CodingAgentProbe {
  constructor(
    private readonly runner: CommandRunner,
    private readonly store: ProbeStore = new MemoryProbeStore(),
    private readonly ttlMs: number = DEFAULT_PROBE_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Throws a `no coding agent: ...` error when the host has no copilot actor, a plain error when it cannot tell. */
  async require(repo: string): Promise<void> {
    const ref = parseRepoRef(assertRepo(repo))!;
    const key = `${ref.host}/${ref.owner}/${ref.repo}`;
    const hit = this.store.get(key);
    const fresh = hit !== undefined && this.now() - hit.at < this.ttlMs ? hit : undefined;
    const record = fresh ?? (await this.ask(ref, key));
    if (!record.hasCopilot) {
      throw new Error(
        `${NO_CODING_AGENT_PREFIX}${ref.host} offers no copilot actor that can be assigned issues in ${ref.owner}/${ref.repo}, so the hosted coding agent cannot run there`,
      );
    }
  }

  private async ask(ref: { host: string; owner: string; repo: string }, key: string): Promise<ProbeRecord> {
    const result = await this.runner.run('gh', [
      'api',
      'graphql',
      '--hostname',
      ref.host,
      '-f',
      `query=${SUGGESTED_ACTORS_QUERY}`,
      '-F',
      `owner=${ref.owner}`,
      '-F',
      `name=${ref.repo}`,
    ]);
    if (result.code !== 0) {
      throw new Error(`could not check who can be assigned issues on ${ref.host} (gh api graphql failed: ${result.stderr.trim().slice(0, 300)})`);
    }
    let json: ActorsJson;
    try {
      json = JSON.parse(result.stdout) as ActorsJson;
    } catch {
      throw new Error(`could not check who can be assigned issues on ${ref.host} (gh printed something that is not JSON)`);
    }
    const nodes = json.data?.repository?.suggestedActors?.nodes;
    if (!Array.isArray(nodes)) {
      throw new Error(`could not check who can be assigned issues on ${ref.host} (the answer had no suggestedActors list)`);
    }
    const record: ProbeRecord = { hasCopilot: nodes.some((n) => /^copilot/i.test(n.login ?? '')), at: this.now() };
    this.store.set(key, record);
    return record;
  }
}

export interface GhCodingAgentOptions {
  /** J1: checked before any assignment. Left out, nothing is probed (tests that script `gh` themselves). */
  probe?: CodingAgentProbe;
  /** Wait before each poll's check, so 20 polls span a realistic agent run. */
  pollIntervalMs?: number | (() => number | undefined);
  /** Granularity at which the wait notices the kill switch. */
  stopCheckEveryMs?: number;
}

export const DEFAULT_POLL_INTERVAL_MS = 45_000;

interface IssueView {
  state?: string;
  closedByPullRequestsReferences?: { number?: number }[];
}

interface PrView {
  headRefName?: string;
  url?: string;
  state?: string;
}

export class GhCodingAgent implements CodingAgentPort {
  private readonly pollIntervalMs: () => number;
  private readonly stopCheckEveryMs: number;
  private readonly probe?: CodingAgentProbe;

  constructor(
    private readonly runner: CommandRunner,
    private readonly sleeper: Sleeper,
    private readonly stop: StopCheck,
    options: GhCodingAgentOptions = {},
  ) {
    // A function is read at each wait, so `jobs.agentPollIntervalSeconds` changes need no reload.
    const poll = options.pollIntervalMs;
    this.pollIntervalMs = () => (typeof poll === 'function' ? poll() : poll) ?? DEFAULT_POLL_INTERVAL_MS;
    this.stopCheckEveryMs = options.stopCheckEveryMs ?? 5_000;
    this.probe = options.probe;
  }

  async assign(ticket: TicketDto, plan: PlanDto, runId: string): Promise<{ handle: string }> {
    assertRunId(runId); // refuse before anything is read or written
    const repo = assertRepo(ticket.repo);
    const title = `[${ticket.id}] ${ticket.title}`.replace(/\s+/g, ' ').trim();
    await this.probe?.require(repo); // J1: no copilot actor on this host means nothing is created or assigned

    // Idempotent per ticket: the Rust decision gate retries a failed run
    // once, and a second `assign` must not start a second agent on the same
    // ticket. An open issue already titled `[KEY] ...` is that run.
    const existing = await this.runner.run('gh', [
      'issue',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--search',
      `[${ticket.id}] in:title`,
      '--json',
      'number,title',
      '--limit',
      '10',
    ]);
    if (existing.code === 0) {
      const open = JSON.parse(existing.stdout || '[]') as { number?: number; title?: string }[];
      const hit = open.find((issue) => typeof issue.number === 'number' && issue.title?.startsWith(`[${ticket.id}] `));
      if (hit) {
        return { handle: `${repo}#${hit.number}` };
      }
    }

    const result = await this.runner.run('gh', [
      'issue',
      'create',
      '--repo',
      repo,
      '--title',
      title,
      '--body',
      markWrite(buildIssueBody(ticket, plan), runId),
      '--assignee',
      '@copilot',
    ]);
    if (result.code !== 0) {
      throw new Error(`gh issue create failed: ${result.stderr.trim().slice(0, 300)}`);
    }
    const match = /\/issues\/(\d+)/.exec(result.stdout);
    if (!match) {
      throw new Error('gh issue create did not print an issue URL');
    }
    return { handle: `${repo}#${match[1]}` };
  }

  async poll(handle: string): Promise<AgentPollResult> {
    const parsed = HANDLE_RE.exec(handle);
    if (!parsed) {
      throw new Error(`'${handle}' is not a coding-agent handle`);
    }
    const [, rawRepo, issue] = parsed;
    const repo = assertRepo(rawRepo!);

    if (!(await this.waitOrStop())) {
      return { status: 'pending' }; // stopped: the Rust side sees its own cancel next.
    }

    const issueResult = await this.runner.run('gh', [
      'issue',
      'view',
      issue,
      '--repo',
      repo,
      '--json',
      'state,closedByPullRequestsReferences',
    ]);
    if (issueResult.code !== 0) {
      throw new Error(`gh issue view failed: ${issueResult.stderr.trim().slice(0, 300)}`);
    }
    const view = JSON.parse(issueResult.stdout) as IssueView;
    const linked = (view.closedByPullRequestsReferences ?? []).filter((ref) => typeof ref.number === 'number');
    if (linked.length === 0) {
      return view.state === 'CLOSED'
        ? { status: 'failed', reason: 'the issue was closed without a linked pull request' }
        : { status: 'pending' };
    }

    const prNumber = String(linked[linked.length - 1].number);
    const prResult = await this.runner.run('gh', [
      'pr',
      'view',
      prNumber,
      '--repo',
      repo,
      '--json',
      'headRefName,url,state',
    ]);
    if (prResult.code !== 0) {
      throw new Error(`gh pr view failed: ${prResult.stderr.trim().slice(0, 300)}`);
    }
    const pr = JSON.parse(prResult.stdout) as PrView;
    if (pr.state === 'CLOSED') {
      return { status: 'failed', reason: 'the agent\'s pull request was closed without merging' };
    }
    if (typeof pr.url !== 'string' || typeof pr.headRefName !== 'string') {
      throw new Error('gh pr view returned no url/branch');
    }
    return { status: 'pr_opened', pr_url: pr.url, branch: assertBranch(pr.headRefName) };
  }

  /** Sleeps `pollIntervalMs` in slices; false when the kill switch latched. */
  private async waitOrStop(): Promise<boolean> {
    let remaining = this.pollIntervalMs();
    while (remaining > 0) {
      if (await this.stop.isStopped()) return false;
      const slice = Math.min(this.stopCheckEveryMs, remaining);
      await this.sleeper.sleep(slice);
      remaining -= slice;
    }
    return !(await this.stop.isStopped());
  }
}
