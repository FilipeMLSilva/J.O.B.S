// The `code-history` source: WHY the code is the way it is. On the lines the codebase source located: `git log -L` (the history of those
// lines) and `git blame` (who last wrote each); for each relevant commit the date, author, subject, the ticket key in its message or branch, and the pull
// request (`gh pr list --search <sha>`); then the user story that caused the behaviour is read through Jira (summary, status, description). Needs history:
// the no-checkout path is a blobless partial clone, never a shallow one. READ-ONLY. No `vscode` import.

import type { ResearchBlock, ResearchBudget, ResearchSource, ResearchTicket } from '../../sources.js';
import { capTotal } from '../../safety.js';
import { blameShas, parseCommits, RESEARCH_LOG_FORMAT, ticketKeyIn } from '../gitRead.js';
import { emptyReport, guarded, makeBlock, oneLineOf, qualify, type CommitFact, type ResearchEnv } from '../sourceKit.js';
import { locate, locateFailures, ranges } from './codebase.js';

const SHORT = (sha: string): string => sha.slice(0, 7);
const day = (iso: string): string => (/^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : iso);

export interface CodeHistoryOptions {
  /** Ask `gh` for the pull request of each commit. Default true; a failure is said once and the rest carries on. */
  pullRequests?: boolean;
}

interface PrHit {
  number: number;
  title: string;
  headRefName: string;
  url: string;
}

export function createCodeHistorySource(env: ResearchEnv, options: CodeHistoryOptions = {}): ResearchSource {
  return {
    id: 'code-history',
    async gather(_ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      const report = (env.reports['code-history'] = emptyReport());
      const blocks: ResearchBlock[] = [];
      try {
        if (env.repos.length === 0) {
          report.failed = true;
          report.oneLine = 'No history to read: no repository was opened for this ticket.';
          return [];
        }
        const located = (await locate(env)).filter((f) => f.role === 'code');
        report.failures.push(...locateFailures(env));
        if (located.length === 0) {
          report.oneLine = 'nothing found: no code was located, so there is no history to read';
          return [];
        }
        const seen = new Set<string>();
        const facts: CommitFact[] = [];
        let ghFailed = false;
        let firstFile = '';
        for (const f of located.slice(0, 5)) {
          if (signal?.aborted || facts.length >= env.caps.maxCommits) break;
          // The first cluster of matching lines (the range the codebase source cites first).
          const [from, to] = ranges(
            f.lines.map((l) => l.n),
            1,
            1_000_000,
            1,
          )[0] ?? [f.lines[0]!.n, f.lines[0]!.n];
          const path = qualify(env.repos, f.repo, f.path);
          firstFile ||= f.path.split('/').pop() ?? f.path;
          const shas: string[] = [];
          const logged = await guarded(report, `history of ${path}:${from}-${to}`, () => f.repo.git.git(['log', '-s', RESEARCH_LOG_FORMAT, '-n', '6', `-L${from},${to}:${f.path}`]));
          for (const c of parseCommits(logged ?? '')) shas.push(c.sha);
          const blamed = await guarded(report, `blame of ${path}:${from}-${to}`, () => f.repo.git.git(['blame', '--porcelain', '-L', `${from},${to}`, '--', f.path]));
          for (const s of blameShas(blamed ?? '')) if (!shas.includes(s)) shas.push(s);
          for (const sha of shas) {
            if (seen.has(sha) || facts.length >= env.caps.maxCommits) continue;
            seen.add(sha);
            const info = await guarded(report, `commit ${SHORT(sha)}`, () => f.repo.git.commitInfo(sha));
            if (!info) continue;
            const fact: CommitFact = { sha: info.sha, subject: info.subject, author: info.author, date: info.date };
            let key = ticketKeyIn(`${info.subject}\n${info.body}`);
            if (options.pullRequests !== false && !ghFailed) {
              const before = report.failures.length;
              const pr = await guarded(report, `pull request of ${SHORT(sha)}`, async (): Promise<PrHit | undefined> => {
                const out = await f.repo.git.gh(['pr', 'list', '--search', info.sha, '--state', 'merged', '--json', 'number,title,headRefName,url', '--limit', '3', ...(f.repo.ghName ? ['--repo', f.repo.ghName] : [])]);
                return (JSON.parse(out || '[]') as PrHit[])[0];
              });
              // The first failure of the pull-request lookup is listed once; later commits do not ask again.
              if (report.failures.length > before) ghFailed = true;
              if (pr) {
                fact.pr = { number: pr.number, title: pr.title, url: pr.url };
                key ||= ticketKeyIn(`${pr.title}\n${pr.headRefName}`);
              }
            }
            if (key) fact.key = key;
            facts.push(fact);
            blocks.push(
              makeBlock(
                'code-history',
                `Commit ${SHORT(info.sha)} by ${info.author}, ${day(info.date)}: ${oneLineOf(info.subject).slice(0, 100)}${key ? ` (${key})` : ''}`,
                [info.subject, info.body, `It touched ${path}:${from}-${to}.`, fact.pr ? `Pull request #${fact.pr.number}: ${fact.pr.title}` : ''].filter((x) => x.length > 0).join('\n'),
                `commit:${info.sha}`,
                env.caps.maxBlockChars,
              ),
            );
          }
        }
        // The user story behind each commit that names one (the behaviour's reason).
        const read = new Set<string>();
        for (const fact of facts) {
          const key = fact.key;
          if (!key || read.has(key) || !env.jira) continue;
          read.add(key);
          const issue = await guarded(report, `ticket ${key}`, () => env.jira!.issue(key, ['summary', 'description', 'status']));
          if (!issue) continue;
          const fields = (issue['fields'] ?? {}) as Record<string, unknown>;
          const summary = typeof fields['summary'] === 'string' ? fields['summary'] : '';
          const status = (fields['status'] as { name?: string } | undefined)?.name ?? '';
          const description = typeof fields['description'] === 'string' ? fields['description'] : '';
          blocks.push(makeBlock('code-history', `${key}: the user story behind commit ${SHORT(fact.sha)}${status ? ` [${status}]` : ''}`, `${summary}\n${description}`, `ticket:${key}`, env.caps.maxBlockChars));
        }
        env.facts.commits = facts;
        if (facts.length === 0) {
          report.oneLine = 'nothing found: git has no commit for those lines';
          return [];
        }
        const first = facts[0]!;
        report.citation = `commit:${SHORT(first.sha)}`;
        report.oneLine = `git log and blame on ${firstFile} · ${oneLineOf(first.subject).slice(0, 70)}${first.key ? ` (${first.key})` : ''}`;
        return capTotal(blocks, budget.maxChars);
      } catch (err) {
        report.failed = true;
        report.failures.push(err instanceof Error ? err.message : String(err));
        report.oneLine = `The history could not be read: ${report.failures[0]!.slice(0, 120)}`;
        return capTotal(blocks, budget.maxChars);
      }
    },
  };
}
