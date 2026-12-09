// The `actions` research source (Dev and Review
// profiles). When the ticket's text links a GitHub Actions run (or one job of it), the planner and the code writer read what failed, the way the person
// would: the run's summary (workflow, branch, commit, the jobs and the steps that failed) and the end of each failed step's log. READ-ONLY: `gh run view`
// in the exact shapes the allow-list names (live/allowList.ts), at most 2 runs. No run linked: [] and no call. gh not signed in to that host, or the run
// gone: [] and ONE trace line. Never throws. No `vscode` import.

import type { CommandRunner } from '../wizard/ports.js';
import { RUN_VIEW_FIELDS } from '../live/allowList.js';
import { addFlag, capTotal, cutText, EpisodeOnce, errorText, safeLabel, safetyPass } from './safety.js';
import type { ResearchBlock, ResearchBudget, ResearchFlag, ResearchSource, ResearchTicket } from './sources.js';

export interface ActionsRunRef {
  /** `[host/]owner/name`, gh's `--repo` form (no host for github.com). */
  repo: string;
  run: string;
  job?: string;
  url: string;
}

const RUN_URL = /https?:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/actions\/runs\/(\d{1,16})(?:\/(?:job|jobs)\/(\d{1,16}))?/g;

/** The Actions runs the ticket's text links (title and description), each once, at most `max`. Pure. */
export function actionsRunsIn(text: string, max = 2): ActionsRunRef[] {
  const out: ActionsRunRef[] = [];
  for (const m of text.matchAll(RUN_URL)) {
    const [url, host, owner, name, run, job] = m;
    const repo = host!.toLowerCase() === 'github.com' ? `${owner}/${name}` : `${host}/${owner}/${name}`;
    if (out.some((r) => r.repo === repo && r.run === run && r.job === job)) continue;
    out.push({ repo, run: run!, ...(job ? { job } : {}), url: url! });
    if (out.length >= max) break;
  }
  return out;
}

interface RunJson {
  name?: string;
  displayTitle?: string;
  workflowName?: string;
  conclusion?: string;
  status?: string;
  event?: string;
  headBranch?: string;
  headSha?: string;
  createdAt?: string;
  jobs?: { databaseId?: number; name?: string; conclusion?: string; steps?: { name?: string; conclusion?: string; number?: number }[] }[];
}

/** The run's summary in plain lines: what ran, where, and which jobs and steps failed. Pure. */
export function runSummary(j: RunJson, focusJob?: string): string {
  const failed = (c?: string): boolean => !!c && !['success', 'skipped', 'neutral'].includes(c);
  const head = [
    `Workflow: ${j.workflowName || j.name || '?'}${j.displayTitle ? ` (${j.displayTitle})` : ''}`,
    `Result: ${j.conclusion || j.status || '?'}${j.event ? ` · trigger ${j.event}` : ''}${j.headBranch ? ` · branch ${j.headBranch}` : ''}${j.headSha ? ` · commit ${j.headSha.slice(0, 10)}` : ''}${j.createdAt ? ` · ${j.createdAt}` : ''}`,
  ];
  const jobs = (j.jobs ?? []).filter((x) => failed(x.conclusion) || String(x.databaseId) === focusJob);
  for (const job of jobs.slice(0, 6)) {
    const steps = (job.steps ?? []).filter((s) => failed(s.conclusion)).map((s) => `${s.name ?? `step ${s.number ?? '?'}`} (${s.conclusion})`);
    head.push(`Job "${job.name ?? job.databaseId}": ${job.conclusion ?? '?'}${steps.length ? `; failed steps: ${steps.join(', ')}` : ''}`);
  }
  if ((j.jobs ?? []).length && !jobs.length) head.push('No job failed.');
  return head.join('\n');
}

/**
 * The end of each failed step's log (where the error is), from `gh run view --log-failed` ("<job>\t<step>\t<time> <line>"): per step, its last `perStep`
 * lines with the timestamps dropped. Pure.
 */
export function failedLogTail(log: string, perStep = 60): string {
  const steps = new Map<string, string[]>();
  for (const raw of log.split(/\r?\n/)) {
    const parts = raw.split('\t');
    if (parts.length < 3) continue;
    const key = `${parts[0]} / ${parts[1]}`;
    const line = parts.slice(2).join('\t').replace(/^\uFEFF?\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, '');
    (steps.get(key) ?? steps.set(key, []).get(key)!).push(line);
  }
  return [...steps.entries()].map(([k, lines]) => `--- ${k} (last ${Math.min(perStep, lines.length)} of ${lines.length} lines) ---\n${lines.slice(-perStep).join('\n')}`).join('\n');
}

export interface ActionsSourceDeps {
  /** The guarded runner (`gh run view` in its read-only shapes only). Undefined: the source reads nothing. */
  gh: () => CommandRunner | undefined;
  report: (what: string) => void;
  trace?: (line: string) => void;
  /** Runs read at most. Default 2. */
  maxRuns?: number;
  /** Characters kept of one run's log. Default 6_000. */
  maxLogChars?: number;
  /** How long research waits for this source at least. Default 45 s. */
  minTimeoutMs?: number;
}

export function createActionsSource(deps: ActionsSourceDeps): ResearchSource {
  const episode = new EpisodeOnce(deps.report);
  const trace = (l: string): void => {
    try {
      deps.trace?.(`[jobs-research] ${l}`);
    } catch {
      // a broken trace never breaks research
    }
  };
  return {
    id: 'actions',
    // A run's JSON and its failed log over gh, on a GitHub Enterprise host, take longer than the step's few seconds
    minTimeoutMs: deps.minTimeoutMs ?? 45_000,
    async gather(ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      const runs = actionsRunsIn(`${ticket.title ?? ''}\n${ticket.description ?? ''}`, deps.maxRuns ?? 2);
      if (runs.length === 0) return [];
      const gh = deps.gh();
      if (!gh) {
        trace(`GitHub Actions: ${runs.map((r) => r.url).join(', ')} linked, but gh is not available; skipped`);
        return [];
      }
      try {
        // the linked runs are read side by side (each is two gh calls)
        const read = await Promise.all(
          runs.map(async (r): Promise<ResearchBlock | undefined> => {
            if (signal?.aborted) return undefined;
            const view = await gh.run('gh', ['run', 'view', r.run, '--repo', r.repo, '--json', RUN_VIEW_FIELDS]);
            if (view.code !== 0) {
              trace(`GitHub Actions: run ${r.run} of ${r.repo} could not be read (${safeLabel(view.stderr.trim().split('\n')[0] ?? '').text.slice(0, 160) || `exit ${view.code}`}); sign in with gh auth login --hostname <host> if it is a GitHub Enterprise host`);
              return undefined;
            }
            let json: RunJson = {};
            try {
              json = JSON.parse(view.stdout) as RunJson;
            } catch {
              json = {};
            }
            const log = await gh.run('gh', r.job ? ['run', 'view', '--job', r.job, '--repo', r.repo, '--log-failed'] : ['run', 'view', r.run, '--repo', r.repo, '--log-failed']);
            const tail = log.code === 0 ? failedLogTail(log.stdout) : '';
            return actionsBlock(r, json, tail, deps.maxLogChars ?? 6_000);
          }),
        );
        const blocks = read.filter((b): b is ResearchBlock => b !== undefined);
        episode.ok();
        return capTotal(blocks, budget.maxChars);
      } catch (err) {
        episode.failed(`actions research: ${errorText(err).slice(0, 200)}`);
        trace(`GitHub Actions: could not be read (${safeLabel(errorText(err)).text.slice(0, 200)})`);
        return [];
      }
    },
  };
}

function actionsBlock(r: ActionsRunRef, json: RunJson, tail: string, max: number): ResearchBlock {
  const title = safeLabel(`GitHub Actions run ${r.run}${r.job ? `, job ${r.job}` : ''} of ${r.repo.split('/').slice(-2).join('/')}: ${json.workflowName || json.name || 'workflow'} (${json.conclusion || json.status || '?'})`);
  const summary = runSummary(json, r.job);
  // the error is at the end of a log: the summary is kept whole, the log's head is what gives way
  const room = Math.max(0, max - summary.length - 40);
  const logText = tail ? (tail.length > room ? `...\n${tail.slice(tail.length - room)}` : tail) : '(the failed steps\' log could not be read)';
  const safe = safetyPass(`${summary}\n\nFailed steps' log (the end of each):\n${logText}`);
  const flags: ResearchFlag[] = [...safe.flags];
  if (title.redacted) addFlag(flags, 'secret-redacted');
  if (tail.length > room) addFlag(flags, 'truncated');
  const cut = cutText(safe.text, max + 200);
  if (cut.truncated) addFlag(flags, 'truncated');
  // the ref names the run, never the host
  return { source: 'actions', title: title.text, text: cut.text, ref: `${r.repo.split('/').slice(-2).join('/')} run ${r.run}${r.job ? ` job ${r.job}` : ''}`, flags };
}
