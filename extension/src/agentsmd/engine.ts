// Pure orchestration for `J.O.B.S: Generate repo instructions` (the design notes
// D4). The sidecar detects the repo and plans; this asks first and writes only
// on a yes. A personal or hand-written file is never overwritten: the sidecar
// plans a merge (the generated block is appended) and says so in the summary,
// and a hand-edited block is shown as a conflict that is never written.

import type { AgentsmdApplyResult, AgentsmdFilePlan, AgentsmdPlan, AgentsmdPrompter, AgentsmdSidecar } from './ports.js';

const MAX_DIFF_LINES_SHOWN = 12;

const ACTION_WORDS: Record<AgentsmdFilePlan['action'], string> = {
  create: 'create',
  merge: 'add to the end of your existing file (nothing of yours changes)',
  update: 'regenerate its J.O.B.S block only',
  unchanged: 'leave as is',
  conflict: 'NOT touch',
};

/** The text the approval prompt shows. Exported for tests. */
export function summarizePlan(plan: AgentsmdPlan): string {
  const lines: string[] = [];
  for (const f of plan.files) {
    if (f.action === 'unchanged') {
      continue;
    }
    lines.push(`${f.path}: ${ACTION_WORDS[f.action]}. ${f.reason}.`);
    if (f.action !== 'conflict') {
      for (const d of f.diff.slice(0, MAX_DIFF_LINES_SHOWN)) {
        lines.push(`    ${d}`);
      }
      if (f.diff.length > MAX_DIFF_LINES_SHOWN) {
        lines.push(`    ... ${f.diff.length - MAX_DIFF_LINES_SHOWN} more line(s)`);
      }
    }
  }
  return lines.join('\n');
}

export interface AgentsmdEngineOptions {
  sidecar: AgentsmdSidecar;
  prompter: AgentsmdPrompter;
}

export class AgentsmdEngine {
  constructor(private readonly options: AgentsmdEngineOptions) {}

  /** The files written, or undefined if there was nothing to do, the user
   * dismissed or declined, or it failed. */
  async generate(repoPath?: string): Promise<string[] | undefined> {
    const { sidecar, prompter } = this.options;
    const repo = repoPath ?? (await prompter.pickRepo());
    if (repo === undefined) {
      return undefined;
    }
    try {
      const plan = await sidecar.request<AgentsmdPlan>('agentsmd/plan', { repoPath: repo });
      const conflicts = plan.files.filter((f) => f.action === 'conflict').map((f) => f.path);
      const lintFailures = plan.files.filter((f) => f.lint.length > 0);
      if (lintFailures.length > 0) {
        await prompter.showError(
          `Generated instructions failed lint, nothing written: ${lintFailures.map((f) => `${f.path} (${f.lint[0]})`).join('; ')}`,
        );
        return undefined;
      }
      if (!plan.anyChanges) {
        if (conflicts.length > 0) {
          await prompter.showResult([], conflicts);
        } else {
          await prompter.showUpToDate();
        }
        return [];
      }
      const approved = await prompter.confirm(summarizePlan(plan));
      if (!approved) {
        return undefined;
      }
      const result = await sidecar.request<AgentsmdApplyResult>('agentsmd/apply', { repoPath: repo, approved: true });
      await prompter.showResult(result.written, conflicts);
      return result.written;
    } catch (err) {
      await prompter.showError(`Generating repo instructions failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
}
