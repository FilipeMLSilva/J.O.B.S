// Test doubles for agentsmd/*.

import type { AgentsmdApplyResult, AgentsmdPlan, AgentsmdPrompter, AgentsmdSidecar } from './ports.js';

export class FakeAgentsmdSidecar implements AgentsmdSidecar {
  calls: Array<{ method: string; params: unknown }> = [];
  failWith: Error | undefined;
  plan: AgentsmdPlan = {
    files: [
      { path: 'AGENTS.md', action: 'create', reason: 'no file yet', stale: false, lint: [], diff: ['+ # Agent instructions'] },
      { path: '.github/copilot-instructions.md', action: 'merge', reason: 'existing file kept', stale: false, lint: [], diff: ['+ ## Project'] },
    ],
    anyChanges: true,
    anyConflicts: false,
  };
  applied: AgentsmdApplyResult = { approved: true, written: ['AGENTS.md', '.github/copilot-instructions.md'] };

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    if (this.failWith) {
      throw this.failWith;
    }
    return (method === 'agentsmd/plan' ? this.plan : this.applied) as T;
  }
}

export class FakeAgentsmdPrompter implements AgentsmdPrompter {
  repo: string | undefined = '/repo';
  answer = true;
  confirmations: string[] = [];
  upToDate = 0;
  results: Array<{ written: string[]; conflicts: string[] }> = [];
  errors: string[] = [];

  async pickRepo(): Promise<string | undefined> {
    return this.repo;
  }
  async confirm(summary: string): Promise<boolean> {
    this.confirmations.push(summary);
    return this.answer;
  }
  async showUpToDate(): Promise<void> {
    this.upToDate += 1;
  }
  async showResult(written: string[], conflicts: string[]): Promise<void> {
    this.results.push({ written, conflicts });
  }
  async showError(message: string): Promise<void> {
    this.errors.push(message);
  }
}
