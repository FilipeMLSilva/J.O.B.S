// `J.O.B.S: Run ticket` — the pure logic (the design notes B8), free of
// `vscode` so it is unit-tested with fakes; panel.ts is the production
// wiring. This class decides nothing about the pipeline: it checks the
// three things that must refuse a run *before* anything is asked or sent
// (degraded, PO mode, kill switch), asks for the ticket key, then makes one
// `pipeline/runLive` call and reports what came back. Step order, the
// allow-list, the sensitive-ticket stop and the secret scan all live in the
// Rust sidecar; the ports the sidecar calls back into are answered by
// `handlers` (built here so they only work while a run is in flight).

import { buildLiveHandlers, type LiveHandler, LIVE_METHODS } from './handlers.js';
import type { CodingAgentPort, GitInspectorPort, TicketSourcePort } from './ports.js';
import { budgetParams } from './budgetParams.js';
import { codeWrittenByParams } from './devParams.js';
import { contextParams, routeParams, type RoutingSettings } from './contextParams.js';
import type { BudgetLimits } from '../budget/ports.js';
import { localDecisionParams } from '../rlcd/localDecisionParams.js';
import { TICKET_KEY_RE } from './ticketSource.js';
import type { ExecMode } from '../wizard/types.js';

export interface RunSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** The slice of `DegradedMonitor` this needs. */
export interface DegradedGate {
  refusalFor(needs: ('sidecar' | 'mcp')[]): string | undefined;
}

export interface RunUi {
  /** Asks for the ticket key; `undefined` when the user dismisses the box. */
  askTicketKey(): Promise<string | undefined>;
  /** Shows progress while `task` runs; `report` updates the one-line message. */
  withProgress<T>(title: string, task: (report: (message: string) => void) => Promise<T>): Promise<T>;
  info(message: string, action?: { label: string; run: () => void }): void;
  warn(message: string): void;
  error(message: string): void;
  /** A decision is waiting: point at the panel. */
  decisionWaiting(): void;
  /** An incident report was written: show the report-ready toast. */
  incidentReady(reportPath: string): void;
  openUrl(url: string): void;
}

/** A setting passed as a number or as a function read now (stage L: settings are read when used). */
export const settingNow = <T,>(v: T | (() => T) | undefined): T | undefined => (typeof v === 'function' ? (v as () => T)() : v);

export const DEFAULT_AGENT_MAX_WAIT_MINUTES = 60;
export const DEFAULT_AGENT_POLL_INTERVAL_SECONDS = 45;

/** The wait bounds sent to `pipeline/runLive`; unset or non-positive settings fall back to the defaults. */
export function agentWaitParams(
  maxWaitMinutes?: number,
  pollIntervalSeconds?: number,
): { agentMaxWaitMinutes: number; agentPollIntervalSeconds: number } {
  const positive = (n: number | undefined, fallback: number): number =>
    typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : fallback;
  return {
    agentMaxWaitMinutes: positive(maxWaitMinutes, DEFAULT_AGENT_MAX_WAIT_MINUTES),
    agentPollIntervalSeconds: positive(pollIntervalSeconds, DEFAULT_AGENT_POLL_INTERVAL_SECONDS),
  };
}

export interface RunEngineDeps {
  sidecar: RunSidecar;
  degraded: () => DegradedGate | undefined;
  ui: RunUi;
  storagePath: string;
  tickets: TicketSourcePort;
  agent: CodingAgentPort;
  git: GitInspectorPort;
  /** `jobs.agentMaxWaitMinutes`: total time to wait for the coding agent (default 60). */
  agentMaxWaitMinutes?: number | (() => number | undefined);
  /** `jobs.agentPollIntervalSeconds`: time between checks (default 45); the sidecar derives attempts from wait / interval. */
  agentPollIntervalSeconds?: number | (() => number | undefined);
  /** `jobs.budget.*`, read per run; sent as `maxModelRequestsPerRun/PerDay` so the sidecar's D5 guard enforces them. */
  budget?: () => BudgetLimits;
  /** `jobs.context.maxChars` (D7), read per run; sent as `maxContextChars` so the sidecar caps every model input. */
  maxContextChars?: () => number | undefined;
  /** `jobs.routing.repos` (+ `jobs.repo` as the default and the workspace's parent folder as search root), read per run (C4). */
  routing?: () => RoutingSettings | undefined;
  /** `jobs.localDecisions.enabled` (C9), read per run; only an explicit true is sent, so off asks as before. */
  localDecisions?: () => boolean;
  /** Expose Mechanism: a repo whose `repos.json` entry says `codeWrittenBy: "local"` is handed to the
   * E2 local developer agent (edits in the working tree, nothing committed) instead of the coding agent.
   * Production: the `jobs.devAgent` command with the ticket key. */
  localDeveloper?: (ticketKey: string) => Promise<void>;
  /** `jobs.dev.codeWrittenBy` (J1), read per run: for a repo with no `repos.json` entry. Left out, the sidecar's own default (local) applies. */
  codeWrittenBy?: () => string | undefined;
}

export type RunResult =
  | { kind: 'refused'; reason: string }
  | { kind: 'cancelled' }
  | { kind: 'resolved'; status: string; prUrl?: string }
  /** `cause`: the waiting decision's question and context (J11: the run's own reason, such as "JIRA_PERSONAL_TOKEN is not set"). */
  | { kind: 'awaiting_decision'; cause?: string }
  | { kind: 'auto_decided'; option?: string }
  | { kind: 'local_developer'; repo: string }
  | { kind: 'error'; message: string };

interface LiveOutcome {
  status?: string;
  pr_url?: string;
  branch?: string;
  commits?: string[];
  files_touched?: string[];
  missing_planned_files?: string[];
  stage?: string;
  reason?: string;
  secret_labels?: string[];
}

interface LiveResponse {
  status: 'resolved' | 'awaiting_decision' | 'auto_decided' | 'refused' | 'local_developer';
  /** `local_developer`: the repo whose code the local developer agent writes. */
  repo?: string;
  /** C9: what the local model chose on its own (already logged `decided_by: model`). */
  autoDecision?: { option?: string; probability?: number; outcome?: LiveOutcome } | null;
  mode?: string;
  outcome?: LiveOutcome;
  incidentReport?: string | null;
  /** `awaiting_decision`: the raised decision. */
  decision?: { question?: string; context?: string } | null;
  /** Set when the D5 budget stopped the run. */
  /** Set when the D7 cap trimmed a model input. */
  contextCap?: { trimmedCalls: number; largestSentChars: number; summary?: string } | null;
  budgetStop?: { reason: string; scope: string; limit: number; used: number; incidentReport?: string | null } | null;
}

export class LiveRunEngine {
  private active = false;
  private currentRunId: string | undefined;
  private reportProgress: (message: string) => void = () => {};

  /** Sidecar -> extension handlers for a live run; register each with
   * `SidecarManager.onSidecarRequest`. */
  readonly handlers: Record<(typeof LIVE_METHODS)[number], LiveHandler>;

  constructor(private readonly deps: RunEngineDeps) {
    this.handlers = buildLiveHandlers({
      tickets: deps.tickets,
      agent: deps.agent,
      git: deps.git,
      isActive: () => this.active,
      runId: () => this.currentRunId,
      progress: (message) => this.reportProgress(message),
    });
  }

  get running(): boolean {
    return this.active;
  }

  /** The id of the live run in flight; goes into the issue body's provenance marker. */
  get runId(): string | undefined {
    return this.currentRunId;
  }

  async runTicket(): Promise<RunResult> {
    const { ui, sidecar } = this.deps;

    if (this.active) {
      return this.refuse('A ticket run is already in progress.');
    }

    const degradedRefusal = this.deps.degraded()?.refusalFor(['sidecar', 'mcp']);
    if (degradedRefusal) {
      return this.refuse(degradedRefusal);
    }

    let mode: ExecMode;
    try {
      // `mode/init` (not `mode/get`): idempotent, and it is what opens the
      // sidecar's mode store for this storage path if nothing has yet.
      mode = (await sidecar.request<{ mode: ExecMode }>('mode/init', { storagePath: this.deps.storagePath })).mode;
    } catch (err) {
      return this.refuse(`J.O.B.S could not confirm its mode, so nothing was started — ${errorText(err)}`);
    }
    if (mode !== 'dev') {
      return this.refuse(
        'Run ticket is a Dev-mode command and J.O.B.S is in PO mode, so nothing was started. Switch mode with "J.O.B.S: Switch Mode (Dev/PO)".',
      );
    }

    try {
      const status = await sidecar.request<{ stopped: boolean }>('control/status', {});
      if (status.stopped) {
        return this.refuse('J.O.B.S is stopped, so nothing was started. Use "J.O.B.S: Resume" first.');
      }
    } catch (err) {
      return this.refuse(`J.O.B.S could not read the kill switch, so nothing was started — ${errorText(err)}`);
    }

    await this.applyApprovedProposals();

    const entered = await ui.askTicketKey();
    if (entered === undefined) {
      return { kind: 'cancelled' };
    }
    const key = entered.trim().toUpperCase();
    if (!TICKET_KEY_RE.test(key)) {
      return this.refuse(`'${entered.trim()}' is not a ticket key like ABC-123.`);
    }

    this.active = true;
    this.currentRunId = `live-${Date.now().toString(36)}`;
    try {
      await sidecar.request('mode/taskStarted', {});
      const response = await ui.withProgress(`J.O.B.S: ${key}`, async (report) => {
        this.reportProgress = report;
        report('Starting');
        return sidecar.request<LiveResponse>('pipeline/runLive', {
          ticket_id: key,
          storagePath: this.deps.storagePath,
          ...agentWaitParams(settingNow(this.deps.agentMaxWaitMinutes), settingNow(this.deps.agentPollIntervalSeconds)),
          ...budgetParams(this.deps.budget),
          ...contextParams(this.deps.maxContextChars),
          ...routeParams(this.deps.routing),
          ...localDecisionParams(this.deps.localDecisions),
          ...codeWrittenByParams(this.deps.codeWrittenBy),
        });
      });
      if (response.status === 'local_developer') return await this.handOffToLocalDeveloper(key, response.repo ?? '');
      return this.present(key, response);
    } catch (err) {
      const message = `J.O.B.S could not finish ${key} — ${errorText(err)}`;
      ui.error(message);
      return { kind: 'error', message };
    } finally {
      this.active = false;
      this.currentRunId = undefined;
      this.reportProgress = () => {};
      await sidecar.request('mode/taskFinished', {}).catch(() => undefined);
    }
  }

  /** C4: an unrouted repo is added to the exposed folder (repos.json, its profile, its AGENTS.md block) only after its popup was approved (option 1);
   * the sidecar reads that approval from the decision ledger and writes nothing else. Best effort. */
  private async applyApprovedProposals(): Promise<void> {
    try {
      const { searchRoots } = routeParams(this.deps.routing);
      const out = await this.deps.sidecar.request<{ written?: string[]; needsExpose?: boolean }>('route/applyProposals', {
        storagePath: this.deps.storagePath,
        searchRoots: searchRoots ?? [],
      });
      if (out.needsExpose) {
        // Approved repos land in the exposed folder; with Expose Mechanism off nothing is written anywhere.
        this.deps.ui.info('You approved adding a repo to J.O.B.S, but Expose Mechanism is off, so nothing was written. Press Expose Mechanism (setup wizard or J.O.B.S: Settings), then run the ticket again.');
      } else if (out.written && out.written.length > 0) {
        this.deps.ui.info(`J.O.B.S added the repo you approved (${out.written.length} file(s): repos.json, its profile, the repo's AGENTS.md block): ${out.written.join(', ')}`);
      }
    } catch {
      // An older sidecar without the method, or a store that is not open yet: nothing to apply.
    }
  }

  /** The sidecar stopped before assigning the coding agent because repos.json says this repo is written locally.
   * The local developer agent has its own gate (mode lock, kill switch, degraded) and its own approval. */
  private async handOffToLocalDeveloper(key: string, repo: string): Promise<RunResult> {
    const { ui } = this.deps;
    if (!this.deps.localDeveloper) {
      return this.refuse(`${key}: ${repo} is set to local in repos.json, but the local developer agent is not available, so nothing was assigned.`);
    }
    ui.info(`${key}: ${repo} is written locally, so the coding agent was not assigned. The local developer agent takes it on your ticket branch; you review its edits and nothing is committed until you approve it.`);
    await this.deps.localDeveloper(key);
    return { kind: 'local_developer', repo };
  }

  private refuse(reason: string): RunResult {
    this.deps.ui.warn(reason);
    return { kind: 'refused', reason };
  }

  private present(key: string, response: LiveResponse): RunResult {
    const { ui } = this.deps;

    if (response.incidentReport) {
      ui.incidentReady(response.incidentReport);
    }

    if (response.budgetStop) {
      ui.warn(`${key}: stopped by the model-request budget (${response.budgetStop.reason}). Raise jobs.budget.* to go on.`);
    }

    if (response.contextCap && response.contextCap.trimmedCalls > 0) {
      ui.info(`${key}: ${response.contextCap.trimmedCalls} model input(s) were over jobs.context.maxChars and were trimmed (what was left out is in the run's scratchpad).`);
    }

    if (response.status === 'refused') {
      return this.refuse(response.outcome?.reason ?? 'The sidecar refused to start the run.');
    }
    if (response.status === 'awaiting_decision') {
      ui.info(`J.O.B.S needs a decision on ${key} before it can go on.`);
      ui.decisionWaiting();
      const d = response.decision;
      const cause = [d?.question, d?.context].filter((t): t is string => typeof t === 'string' && t.trim() !== '').join(' ');
      return { kind: 'awaiting_decision', ...(cause ? { cause } : {}) };
    }

    if (response.status === 'auto_decided') {
      const auto = response.autoDecision ?? {};
      const chance = typeof auto.probability === 'number' ? ` (${Math.round(auto.probability * 100)}% sure)` : '';
      ui.info(
        `J.O.B.S decided ${key} on its own: "${auto.option ?? 'the recommended option'}"${chance}. ${
          auto.outcome?.reason ?? ''
        } Wrong call? Run "J.O.B.S: Undo last automatic decision".`.replace(/\s+/g, ' '),
      );
      return { kind: 'auto_decided', option: auto.option };
    }

    const outcome = response.outcome ?? {};
    const status = outcome.status ?? 'unknown';
    switch (status) {
      case 'verified': {
        const files = outcome.files_touched?.length ?? 0;
        ui.info(
          `${key}: pull request ready for review, checked against git (${outcome.commits?.length ?? 0} commit(s), ${files} file(s)). It is not merged.`,
          outcome.pr_url ? { label: 'Open PR', run: () => ui.openUrl(outcome.pr_url as string) } : undefined,
        );
        return { kind: 'resolved', status, prUrl: outcome.pr_url };
      }
      case 'flagged':
        ui.warn(
          `${key}: pull request opened but git shows planned files missing (${(outcome.missing_planned_files ?? []).join(', ')}). Review before trusting it: ${outcome.pr_url ?? ''}`,
        );
        return { kind: 'resolved', status, prUrl: outcome.pr_url };
      case 'secret_blocked':
        ui.error(`${key}: the pull request was held back — the diff looks like it contains a secret (${(outcome.secret_labels ?? []).join(', ')}).`);
        return { kind: 'resolved', status };
      case 'stopped':
        ui.info(`${key}: stopped at the "${outcome.stage ?? 'current'}" step. Nothing further was done.`);
        return { kind: 'resolved', status };
      case 'failed':
        ui.error(`${key}: failed at the "${outcome.stage ?? 'unknown'}" step — ${outcome.reason ?? 'no reason given'}.`);
        return { kind: 'resolved', status };
      default:
        ui.error(`${key}: the run ended in an unrecognised state ('${status}').`);
        return { kind: 'resolved', status };
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
