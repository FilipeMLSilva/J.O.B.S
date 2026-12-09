// Model routing by role. Three roles, each with a wanted Copilot model and a fallback chain, matched loosely against
// what Copilot actually lists. `vscode`-free. The ids at work are unknown from the lab, so nothing here assumes one exists:
// a role resolves only to a model that was seen (listed in the editor, or answered a call in the CLI), and the answer is
// remembered with an expiry, like every other capability.
//
// The built-in defaults mirror jobs-expose/src/config.rs (`default_role_model`); models.test.ts pins that they cannot drift.

// Adds a fourth role, `plan` (Opus): it writes the plan the development role then implements. It is TypeScript-only on purpose: the sidecar's
// `models.json` knows the other three, and a prompt that names `plan` is not part of it, so the Rust defaults (and the drift test over them) are untouched.
// Removed the `analyst` role: the AWS Analyst is gone (the allow-list and the Planner check an AWS change).
export type ModelRole = 'summarize' | 'light' | 'development' | 'plan';
export const MODEL_ROLES: readonly ModelRole[] = ['summarize', 'light', 'development', 'plan'];

export const DEFAULT_MODELS: Readonly<Record<ModelRole, string>> = {
  summarize: 'claude-haiku-5.5',
  light: 'claude-haiku-5.5',
  development: 'claude-sonnet-5.5',
  plan: 'claude-opus-5.5',
};

/** Tried, in order, after the wanted model. Development has none: a missing development model is a decision, never a downgrade. */
export const FALLBACKS: Readonly<Record<ModelRole, readonly string[]>> = {
  // Seeds only: the live list is read first (olderSameFamily); these stand in when it names nothing older. Haiku 5.5 -> older Haiku, then the template.
  summarize: ['claude-haiku-4.5'],
  // Haiku 5.5 is the wanted light model; Haiku 4.5 stands in when 5.5 is not listed.
  light: ['claude-haiku-4.5'],
  // Development falls back inside its own family (older Sonnet, from the live list) and says so; nothing here.
  development: [],
  // Planning is not code: when no Opus is listed at all, Sonnet 5.5 plans (a logged note, never a stop).
  plan: ['claude-sonnet-5.5'],
};

export const ROLE_PURPOSE: Readonly<Record<ModelRole, string>> = {
  summarize: 'Inbox and notification summaries, urgency and naming (small context)',
  light: 'The addressed pre-screen, ad-hoc ticket-match ranking, short interpretations',
  development: 'The writer, the checker, review drafts, Re-check, refine, ticket drafts',
  plan: 'The written plan before development (Opus orchestrates, the development model implements)',
};

export function isModelRole(v: unknown): v is ModelRole {
  return v === 'summarize' || v === 'light' || v === 'development' || v === 'plan';
}

export const USER_PICK = 'user-pick';

/** `jobs.models.summaryMaxChars`: the summaries' small context, in characters in (0 turns them off). */
export const DEFAULT_SUMMARY_MAX_CHARS = 4000;

export interface ModelInfo {
  id: string;
  family?: string;
  name?: string;
}

const norm = (s: string | undefined): string => (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * The listed model that `wanted` names, matched loosely and case-insensitively on id, family or name: `grok-4.7` finds family
 * `grok-4.7`, name "Grok 4.7" or id `grok-4.7-fast`, and does not find `grok-4.6`. An exact match beats a prefix, which beats a
 * contained name. `undefined` when none.
 */
export function matchModel<T extends ModelInfo>(models: readonly T[], wanted: string): T | undefined {
  const w = norm(wanted);
  if (!w) return undefined;
  let best: { m: T; rank: number } | undefined;
  for (const m of models) {
    for (const field of [m.id, m.family, m.name]) {
      const f = norm(field);
      if (!f) continue;
      // A version must end where the wanted one ends: `grok47` must not match `grok470`.
      const rank = f === w ? 0 : f.startsWith(w) && !/\d/.test(f.charAt(w.length)) ? 1 : f.includes(w) && !/\d/.test(f.charAt(f.indexOf(w) + w.length)) ? 2 : -1;
      if (rank >= 0 && (!best || rank < best.rank)) best = { m, rank };
    }
  }
  return best?.m;
}

/** A model's family word and version, read from its id, family or name (no list of known families): "claude-haiku-4.5" is haiku 4.5, "Grok 4.7 Fast" is grok 4.7. */
export function parseModel(m: ModelInfo | string): { family: string; version: number[] } | undefined {
  const fields = typeof m === 'string' ? [m] : [m.id, m.family, m.name];
  for (const f of fields) {
    const tokens = (f ?? '').toLowerCase().match(/[a-z]+|\d+(?:\.\d+)*/g) ?? [];
    const at = tokens.findIndex((t) => /^\d/.test(t));
    if (at < 0) continue;
    const words = (list: string[]): string[] => list.filter((t) => /^[a-z]+$/.test(t) && t !== 'claude');
    const family = words(tokens.slice(0, at)).pop() ?? words(tokens.slice(at + 1))[0];
    if (family) return { family, version: tokens[at]!.split('.').map(Number) };
  }
  return undefined;
}

function cmpVersion(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The listed models of the SAME family as `wanted` with an OLDER version, newest first (ids, de-duplicated). Derived from the live list, not from a table. */
export function olderSameFamily(models: readonly ModelInfo[], wanted: string): string[] {
  const w = parseModel(wanted);
  if (!w) return [];
  const older = models
    .map((m) => ({ id: m.id, p: parseModel(m) }))
    .filter((x): x is { id: string; p: { family: string; version: number[] } } => !!x.p && x.p.family === w.family && cmpVersion(x.p.version, w.version) < 0)
    .sort((a, b) => cmpVersion(b.p.version, a.p.version));
  return [...new Set(older.map((x) => x.id))];
}

/** The models to try for a call: wanted first, then the newest older versions of its family from the live list (when given), then (for the J.O.B.S default only) the role's seeds; no repeats. */
export function chainFor(role: ModelRole, wanted: string, models: readonly ModelInfo[] = []): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (m: string): void => {
    const k = norm(m);
    if (m && !seen.has(k)) {
      seen.add(k);
      out.push(m);
    }
  };
  add(wanted);
  for (const id of olderSameFamily(models, wanted)) add(id);
  // The seeds belong to the J.O.B.S default only: a name the user typed falls back by the family rule alone, then the role's end behaviour.
  if (norm(wanted) === norm(DEFAULT_MODELS[role])) for (const m of FALLBACKS[role]) add(m);
  return out;
}

/** Where the model named for a call came from (`modelSource` in `model/request`). */
export type ModelSource = 'repo' | 'prompt' | 'role' | 'default';

/** A pin the user wrote on purpose (a repo's model, a prompt's own models.json entry) is asked for as written. */
export function isExplicitPin(source: string | undefined): boolean {
  return source === 'repo' || source === 'prompt';
}

export interface ProbeStep {
  model: string;
  /** `found` (listed or answered), `missing`, or `skipped` (known missing from a recent probe). */
  result: 'found' | 'missing' | 'skipped';
  id?: string;
  note?: string;
  /** The raw error text that made this step `missing`, sanitised and cut. */
  raw?: string;
}

export interface RoleProbe {
  role: ModelRole;
  wanted: string;
  chain: string[];
  /** The model the role resolves to now, with the exact id found. Absent when none of the chain exists. */
  resolved?: { id: string; name?: string; wanted: string; step: number };
  steps: ProbeStep[];
  probedAt: number;
  expiresAt: number;
  /** `ok` when the wanted model itself resolved; `fell-back` when a later one did; `missing` when none did. */
  status: 'ok' | 'fell-back' | 'missing';
  /** Why it fell back, in words. */
  reason: string;
  /** The raw error text of the steps that failed, sanitised: what the CLI or `vscode.lm` actually said. Absent when nothing failed with a message. */
  rawErrors?: string[];
}

export const PROBE_TTL_MS = 10 * 60_000;
/** A role that resolved to nothing is looked at again sooner. */
export const PROBE_FAILED_TTL_MS = 2 * 60_000;

export function describeProbe(p: RoleProbe): string {
  const got = p.resolved ? `${p.resolved.id}${p.resolved.id.toLowerCase() === p.wanted.toLowerCase() ? '' : ` (wanted ${p.wanted})`}` : 'none available';
  return `${p.role}: ${got}${p.reason ? `. ${p.reason}` : ''}`;
}

/** Remembers probe results per role until they expire. */
export class ProbeBook {
  private byRole = new Map<ModelRole, RoleProbe>();
  private missing = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  get(role: ModelRole): RoleProbe | undefined {
    const p = this.byRole.get(role);
    return p && p.expiresAt > this.now() ? p : undefined;
  }

  /** The last probe even when it has expired (for display: "probed 12 min ago"). */
  last(role: ModelRole): RoleProbe | undefined {
    return this.byRole.get(role);
  }

  set(p: RoleProbe): void {
    this.byRole.set(p.role, p);
  }

  /** Every role's last probe, in the roles' order. */
  all(): RoleProbe[] {
    return MODEL_ROLES.map((r) => this.byRole.get(r)).filter((p): p is RoleProbe => p !== undefined);
  }

  markMissing(model: string): void {
    this.missing.set(norm(model), this.now() + PROBE_FAILED_TTL_MS * 2);
  }

  markFound(model: string): void {
    this.missing.delete(norm(model));
  }

  isKnownMissing(model: string): boolean {
    const until = this.missing.get(norm(model));
    if (until === undefined) return false;
    if (until <= this.now()) {
      this.missing.delete(norm(model));
      return false;
    }
    return true;
  }

  clear(): void {
    this.byRole.clear();
    this.missing.clear();
  }
}

/** Builds a probe from the chain's steps: the first `found` step is the resolution. */
export function buildProbe(role: ModelRole, wanted: string, chain: string[], steps: ProbeStep[], now: number): RoleProbe {
  const idx = steps.findIndex((s) => s.result === 'found');
  const hit = idx >= 0 ? steps[idx]! : undefined;
  const status: RoleProbe['status'] = !hit ? 'missing' : idx === 0 ? 'ok' : 'fell-back';
  const skipped = steps.slice(0, Math.max(idx, 0) || steps.length).filter((s) => s.result !== 'found');
  const reason =
    status === 'ok'
      ? ''
      : `${skipped.map((s) => `${s.model} ${s.result === 'skipped' ? 'was missing a moment ago' : 'is not available'}`).join('; ')}${status === 'fell-back' ? `, so ${hit!.model} is used` : ''}`;
  const rawErrors = steps.map((s) => s.raw).filter((r): r is string => !!r);
  return {
    role,
    wanted,
    chain,
    ...(rawErrors.length ? { rawErrors } : {}),
    ...(hit ? { resolved: { id: hit.id ?? hit.model, wanted: hit.model, step: idx } } : {}),
    steps,
    probedAt: now,
    expiresAt: now + (hit ? PROBE_TTL_MS : PROBE_FAILED_TTL_MS),
    status,
    reason,
  };
}

/** Does this error text say the model itself is not available (so the next one in the chain should be tried)? */
export function isModelUnavailableError(text: string): boolean {
  return /(model[^\n]{0,80}(not (available|found|supported|enabled)|unknown|invalid|unavailable|does not exist|no access|not accessible))|((not (available|found|supported)|unknown|invalid|unsupported)[^\n]{0,40}model)/i.test(text);
}
