// What the rest of J.O.B.S may read about the model roles without touching the routing: each role, the model it wants, the
// model it resolved to (the exact id), when that was probed, and why it fell back. `@jobs /models`, `jobs_sessionContext`,
// Health, Home and the Mechanism view read it. The host fills it in; until then it says nothing is probed.
// `vscode`-free, read-only.

import { MODEL_ROLES, DEFAULT_MODELS, type ModelRole, type RoleProbe } from './roles.js';

export interface RoleStatus {
  role: ModelRole;
  wanted: string;
  /** The exact id found, when one was. */
  resolvedId?: string;
  status: 'ok' | 'fell-back' | 'missing' | 'not-probed';
  probedAt?: number;
  expiresAt?: number;
  reason: string;
  /** What the CLI or `vscode.lm` actually said when a model was refused (sanitised): the field's real wording. */
  rawErrors?: string[];
  /** Requests this role made today (they count against the Copilot budget). */
  requestsToday: number;
}

export interface ModelsStatus {
  roles: RoleStatus[];
  /** `jobs.models.summaryMaxChars` (0 = summaries are off). */
  summaryMaxChars: number;
}

let provider: (() => ModelsStatus) | undefined;

export function setModelsStatusProvider(p: (() => ModelsStatus) | undefined): void {
  provider = p;
}

export function emptyStatus(): ModelsStatus {
  return {
    roles: MODEL_ROLES.map((role) => ({ role, wanted: DEFAULT_MODELS[role], status: 'not-probed' as const, reason: 'not probed yet', requestsToday: 0 })),
    summaryMaxChars: 4000,
  };
}

export function modelsStatus(): ModelsStatus {
  try {
    return provider?.() ?? emptyStatus();
  } catch {
    return emptyStatus();
  }
}

export function statusFromProbes(probes: readonly RoleProbe[], wantedFor: (r: ModelRole) => string, requests: Record<ModelRole, number>, summaryMaxChars: number): ModelsStatus {
  return {
    summaryMaxChars,
    roles: MODEL_ROLES.map((role) => {
      const p = probes.find((x) => x.role === role);
      const base = { role, wanted: wantedFor(role), requestsToday: requests[role] };
      if (!p) return { ...base, status: 'not-probed' as const, reason: 'not probed yet' };
      return {
        ...base,
        status: p.status,
        ...(p.resolved ? { resolvedId: p.resolved.id } : {}),
        probedAt: p.probedAt,
        expiresAt: p.expiresAt,
        reason: p.reason,
        ...(p.rawErrors?.length ? { rawErrors: p.rawErrors } : {}),
      };
    }),
  };
}

function ago(now: number, at: number): string {
  const min = Math.max(0, Math.round((now - at) / 60000));
  return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
}

/** One line per role, for chat, Health and the session context. */
export function describeModelsStatus(s: ModelsStatus, now: number = Date.now()): string[] {
  return s.roles.map((r) => {
    const got = r.status === 'not-probed' ? 'not probed yet' : r.resolvedId ? `resolved to ${r.resolvedId}` : 'no model available';
    const when = r.probedAt ? `, probed ${ago(now, r.probedAt)}${r.expiresAt && r.expiresAt <= now ? ' (expired, probed again on the next call)' : ''}` : '';
    const why = (r.reason && r.status !== 'ok' && r.status !== 'not-probed' ? `. ${r.reason}` : '') + (r.rawErrors?.length ? `. The refusal said: "${r.rawErrors[0]}"` : '');
    return `${r.role}: wants ${r.wanted}, ${got}${when}${why} (${r.requestsToday} request${r.requestsToday === 1 ? '' : 's'} today)`;
  });
}
