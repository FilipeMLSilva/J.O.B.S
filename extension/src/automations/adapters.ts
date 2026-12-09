// E7: the real executor, guard and incident ports, built on what J.O.B.S
// already has. Read-only behaviours call the E1 tool definitions directly
// (under the same mode lock). Writing behaviours only ever start the existing
// command that has its own approval flow; this file never posts, pushes or
// writes to Jira itself. Free of `vscode`: the editor pieces are injected.

import type { ActionDef } from './actions.js';
import type { BudgetLimits, BudgetStatusPayload } from '../budget/ports.js';
import { LM_TOOLS, refusalFor, sanitize, type LmToolDeps } from '../lmtools/core.js';
import { windowFor } from '../standup/window.js';
import type { PeriodKind, SummaryAnswer } from '../standup/ports.js';
import type { ActionResult, ExecutorPort, GuardPort, IncidentPort } from './ports.js';

export interface Sidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** Recipe params, renamed to the field names the E1 tools take. */
function toolInput(action: ActionDef, params: Record<string, string>): Record<string, unknown> {
  switch (action.id) {
    case 'review-draft':
      return { repo: params.repo, number: Number(params.pr), ticketKey: params.ticket };
    case 'story-check':
      return { storyText: params.story };
    default:
      return { ...params };
  }
}

/** Behaviours that write start these existing commands, each with its own approval flow. */
export const WRITE_COMMANDS: Record<string, string | undefined> = {
  'run-ticket': 'jobs.runTicket',
  'log-work': 'jobs.logWork',
  'post-review': 'jobs.postApprovedReviews',
  'jira-write': undefined,
};

export interface ExecutorDeps {
  lm: LmToolDeps;
  sidecar: Sidecar;
  now: () => number;
  runCommand: (command: string) => Promise<unknown>;
}

export class JobsExecutor implements ExecutorPort {
  constructor(private readonly deps: ExecutorDeps) {}

  async run(action: ActionDef, params: Record<string, string>): Promise<ActionResult> {
    if (action.writes) {
      const command = WRITE_COMMANDS[action.id];
      if (!command) return { text: '', refused: `${action.id} has no write path in J.O.B.S yet, so nothing was done.` };
      await this.deps.runCommand(command);
      return { text: `Started ${action.label}. Its own approval prompts decide what is written.` };
    }
    if (action.id === 'standup-summary') {
      const kind = (['today', 'yesterday', 'since-yesterday'] as PeriodKind[]).find((k) => k === params.period) ?? 'since-yesterday';
      const w = windowFor(kind, new Date(this.deps.now()));
      const answer = await this.deps.sidecar.request<SummaryAnswer>('standup/summary', {
        storagePath: this.deps.lm.storagePath,
        sinceMs: w.sinceMs,
        untilMs: w.untilMs,
        label: w.label,
      });
      return { text: sanitize(answer.text) };
    }
    const def = LM_TOOLS.find((t) => t.name === action.lmTool);
    if (!def) return { text: '', failed: true };
    // The mode lock, kill switch and degraded gate, exactly as for Copilot's tool call.
    const refusal = await refusalFor(def, this.deps.lm);
    if (refusal) return { text: '', refused: sanitize(refusal) };
    return { text: sanitize(await def.run(toolInput(action, params), this.deps.lm)) };
  }
}

export interface GuardDeps {
  sidecar: Sidecar;
  storagePath: string;
  degraded: () => { refusalFor(needs: ('sidecar' | 'mcp')[]): string | undefined } | undefined;
  budget: () => BudgetLimits;
}

export class JobsGuard implements GuardPort {
  constructor(private readonly deps: GuardDeps) {}

  async killSwitch(): Promise<string | undefined> {
    const s = await this.deps.sidecar.request<{ stopped: boolean }>('control/status', {});
    return s.stopped ? 'J.O.B.S is stopped (kill switch). The person must resume it.' : undefined;
  }

  degraded(): string | undefined {
    return this.deps.degraded()?.refusalFor(['sidecar']);
  }

  /** Only a behaviour that costs a model call is held to the daily budget; the sidecar enforces it again per run. */
  async budget(action: ActionDef): Promise<string | undefined> {
    if (!action.costsModelCall) return undefined;
    const limits = this.deps.budget();
    const s = await this.deps.sidecar.request<Partial<BudgetStatusPayload>>('budget/status', {
      storagePath: this.deps.storagePath,
      maxModelRequestsPerRun: limits.maxModelRequestsPerRun,
      maxModelRequestsPerDay: limits.maxModelRequestsPerDay,
    });
    const perDay = s.limits?.perDay ?? limits.maxModelRequestsPerDay;
    if (perDay > 0 && (s.requests ?? 0) >= perDay) {
      return `Today's model-request budget (${perDay}) is used up, so a scheduled run is held back.`;
    }
    return undefined;
  }
}

/** Incident reports go through the sidecar (`automation/incident`): closed enums in, sanitized markdown out. */
export class SidecarIncident implements IncidentPort {
  constructor(
    private readonly sidecar: Sidecar,
    private readonly storagePath: string,
    private readonly onReady: (reportPath: string) => void,
  ) {}

  async report(input: Parameters<IncidentPort['report']>[0]): Promise<string | undefined> {
    // recipeId is deliberately not sent: only the closed kind and stage reach the report.
    const r = await this.sidecar.request<{ incidentReport: string | null }>('automation/incident', {
      storagePath: this.storagePath,
      kind: input.kind,
      stage: input.stage,
    });
    if (r.incidentReport) this.onReady(r.incidentReport);
    return r.incidentReport ?? undefined;
  }
}
