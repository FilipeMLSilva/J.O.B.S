// Git and gh for research, READ-ONLY. Every call goes through `researchRefusalFor` (live/allowList.ts, the existing allow-list file):
// a write shape (commit, push, switch, checkout, reset, merge, stash, `-c`, `-C`) is refused before a process starts. No `vscode` import.

import type { CommandRunner } from '../../wizard/ports.js';
import { researchRefusalFor } from '../../live/allowList.js';
import { RESEARCH_LOG_FORMAT } from '../../live/allowList.js';

export { RESEARCH_LOG_FORMAT };

/** A runner that only runs what the research allow-list names. */
export class ResearchRunner implements CommandRunner {
  constructor(private readonly inner: CommandRunner) {}
  async run(command: string, args: string[], opts?: { env?: Record<string, string>; cwd?: string }) {
    const refusal = researchRefusalFor(command, args);
    if (refusal) throw new Error(`refused: ${refusal}`);
    return this.inner.run(command, args, opts);
  }
}

export interface CommitInfo {
  sha: string;
  author: string;
  date: string;
  subject: string;
  body: string;
}

const REC = '\u001e';
const FLD = '\u001f';

/** Parses `RESEARCH_LOG_FORMAT` output. */
export function parseCommits(out: string): CommitInfo[] {
  return out
    .split(REC)
    .map((r) => r.replace(/^\s+/, ''))
    .filter((r) => r.length > 0)
    .map((r) => {
      const [sha = '', author = '', date = '', subject = '', ...body] = r.split(FLD);
      return { sha, author, date, subject, body: body.join(FLD).trim() };
    })
    .filter((c) => /^[0-9a-f]{7,40}$/.test(c.sha));
}

/** A ticket key found in a commit message or a branch name (the first one; `PROJECT-123`). */
export function ticketKeyIn(text: string): string | undefined {
  return /\b([A-Z][A-Z0-9]{1,9}-\d{1,6})\b/.exec(text)?.[1];
}

/** `git blame --porcelain` -> the distinct commit shas that wrote the lines, in order of first appearance. */
export function blameShas(out: string): string[] {
  const seen = new Set<string>();
  for (const m of out.matchAll(/^([0-9a-f]{40}) \d+ \d+/gm)) seen.add(m[1]!);
  return [...seen];
}

/** Convenience over a runner: returns stdout, or throws with git's own words. */
export class ReadGit {
  constructor(
    private readonly runner: CommandRunner,
    readonly cwd: string,
  ) {}

  async git(args: string[]): Promise<string> {
    const r = await this.runner.run('git', args, { cwd: this.cwd });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code}): ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout;
  }

  /** Like `git`, but a non-zero exit is an answer ("not found"), not an error. */
  async gitTry(args: string[]): Promise<{ ok: boolean; stdout: string }> {
    const r = await this.runner.run('git', args, { cwd: this.cwd });
    return { ok: r.code === 0, stdout: r.stdout };
  }

  /** `git grep`: exit 1 is "no match" (an answer, empty), anything else above 1 is a failure. */
  async grep(args: string[]): Promise<string> {
    const r = await this.runner.run('git', args, { cwd: this.cwd });
    if (r.code === 0) return r.stdout;
    if (r.code === 1) return '';
    throw new Error(`git grep failed (exit ${r.code}): ${r.stderr.trim().slice(0, 300)}`);
  }

  async gh(args: string[]): Promise<string> {
    const r = await this.runner.run('gh', args, { cwd: this.cwd });
    if (r.code !== 0) throw new Error(`gh ${args[0]} failed (exit ${r.code}): ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout;
  }

  async commitInfo(sha: string): Promise<CommitInfo | undefined> {
    const r = await this.gitTry(['log', '-1', RESEARCH_LOG_FORMAT, sha]);
    return r.ok ? parseCommits(r.stdout)[0] : undefined;
  }

  async commitExists(sha: string): Promise<boolean> {
    if (!/^[0-9a-f]{7,40}$/.test(sha)) return false;
    return (await this.gitTry(['cat-file', '-e', `${sha}^{commit}`])).ok;
  }
}
