// The sidecar -> extension request handlers for a live Dev run. Rust's
// `DevPipeline` calls these (through `jobs-core`'s remote ports) at each
// step it owns; this file only translates a request into one call on a port
// and reports progress. It holds no step-order logic — that stays in Rust.
//
// Handlers answer only while a run is active (`isActive`), so a stray
// request outside a run is refused rather than reaching Jira or GitHub.

import type { AgentPollResult, CodingAgentPort, GitInspectorPort, PlanDto, TicketDto, TicketSourcePort } from './ports.js';

export type LiveHandler = (params: unknown) => Promise<unknown>;

export interface LiveHandlerDeps {
  tickets: TicketSourcePort;
  agent: CodingAgentPort;
  git: GitInspectorPort;
  isActive: () => boolean;
  /** The id of the run in flight; goes into the issue body's provenance marker. */
  runId: () => string | undefined;
  /** One-line, human-readable progress for the UI. Never carries ticket text. */
  progress?: (message: string) => void;
}

/** Every outbound method name the Rust `remote` ports send. */
export const LIVE_METHODS = [
  'ticket/get',
  'agent/assign',
  'agent/poll',
  'git/branchExists',
  'git/commits',
  'git/diffFiles',
  'git/diffContent',
] as const;

function record(params: unknown, method: string): Record<string, unknown> {
  if (typeof params !== 'object' || params === null) {
    throw new Error(`${method}: params must be an object`);
  }
  return params as Record<string, unknown>;
}

function str(params: Record<string, unknown>, key: string, method: string): string {
  const value = params[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${method}: '${key}' must be a non-empty string`);
  }
  return value;
}

export function buildLiveHandlers(deps: LiveHandlerDeps): Record<(typeof LIVE_METHODS)[number], LiveHandler> {
  const guarded =
    (method: string, fn: LiveHandler): LiveHandler =>
    async (params) => {
      if (!deps.isActive()) {
        throw new Error(`${method}: no live ticket run is in progress`);
      }
      return fn(params);
    };
  const say = (message: string) => deps.progress?.(message);

  return {
    'ticket/get': guarded('ticket/get', async (params) => {
      const key = str(record(params, 'ticket/get'), 'ticket_id', 'ticket/get');
      say(`Reading ${key} from the tracker`);
      return deps.tickets.getTicket(key);
    }),
    'agent/assign': guarded('agent/assign', async (params) => {
      const p = record(params, 'agent/assign');
      say('Assigning to the coding agent');
      const runId = deps.runId();
      if (!runId) throw new Error('agent/assign: no run id for the provenance marker');
      return deps.agent.assign(p.ticket as TicketDto, p.plan as PlanDto, runId);
    }),
    'agent/poll': guarded('agent/poll', async (params) => {
      const handle = str(record(params, 'agent/poll'), 'handle', 'agent/poll');
      say('Waiting for the coding agent');
      const result: AgentPollResult = await deps.agent.poll(handle);
      if (result.status === 'pr_opened') say('The agent opened a pull request; verifying it against git');
      return result;
    }),
    'git/branchExists': guarded('git/branchExists', async (params) => {
      const p = record(params, 'git/branchExists');
      return { exists: await deps.git.branchExists(str(p, 'repo', 'git/branchExists'), str(p, 'branch', 'git/branchExists')) };
    }),
    'git/commits': guarded('git/commits', async (params) => {
      const p = record(params, 'git/commits');
      return { commits: await deps.git.commits(str(p, 'repo', 'git/commits'), str(p, 'branch', 'git/commits')) };
    }),
    'git/diffFiles': guarded('git/diffFiles', async (params) => {
      const p = record(params, 'git/diffFiles');
      return { files: await deps.git.diffFiles(str(p, 'repo', 'git/diffFiles'), str(p, 'branch', 'git/diffFiles')) };
    }),
    'git/diffContent': guarded('git/diffContent', async (params) => {
      const p = record(params, 'git/diffContent');
      say('Scanning the diff for secrets');
      return { content: await deps.git.diffContent(str(p, 'repo', 'git/diffContent'), str(p, 'branch', 'git/diffContent')) };
    }),
  };
}
