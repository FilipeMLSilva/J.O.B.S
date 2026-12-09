// The repository-provision spec, parsed STRICTLY (like teamPlan.ts): the Developer's `jobs_provisionRepo` action carries data, never commands. An unknown field, an unknown
// permission or a secret VALUE rejects the spec with the reason. Only secret NAMES exist in the spec: there is no field a value could travel in. Nothing here runs anything.
// `vscode`-free.

import { createHash } from 'node:crypto';

export type Visibility = 'private' | 'internal' | 'public';
export const TEAM_PERMISSIONS = ['pull', 'triage', 'push', 'maintain', 'admin'] as const;
export type TeamPermission = (typeof TEAM_PERMISSIONS)[number];

export interface ProvisionSpec {
  host?: string;
  owner: string;
  name: string;
  visibility: Visibility;
  description: string;
  teams: { name: string; permission: TeamPermission }[];
  labels: { name: string; color?: string; description?: string }[];
  environments: string[];
  /** NAMES only. A value has no field to travel in. */
  secretNames: string[];
  /** Applied LAST. Absent: none is applied. */
  branchProtection?: { branch: string; requiredReviews: number; requiredChecks: string[] };
  /** Repository topics (added, never removed). Absent: none. */
  topics?: string[];
  /** Merge options of the new repository (only the keys given are set). Absent: GitHub's defaults. */
  mergeOptions?: MergeOptions;
  /** An existing repository whose readable settings fill the fields this spec leaves unset (read-only). `owner/name` or `host/owner/name`. */
  likeRepo?: string;
  /** Only with `likeRepo`: the keys the person (or the playbook) set, so a fill never overrides one. Absent otherwise. */
  set?: string[];
}

export interface MergeOptions {
  allowSquashMerge?: boolean;
  allowMergeCommit?: boolean;
  allowRebaseMerge?: boolean;
  deleteBranchOnMerge?: boolean;
}
export const MERGE_OPTION_KEYS = ['allowSquashMerge', 'allowMergeCommit', 'allowRebaseMerge', 'deleteBranchOnMerge'] as const;

/** What `likeRepo` did, for the approval card: the fields filled from the reference, and the fields it could not read (with why). */
export interface LikeInfo {
  ref: string;
  copied: string[];
  notCopied: { field: string; why: string }[];
}

/** What a Developer action may carry besides the spec: the keys J.O.B.S sets or owns (devActions.ts RESERVED). */
const OWNED = new Set(['ticket', 'why', 'env', 'environment']);
const KEYS = new Set(['host', 'owner', 'name', 'visibility', 'description', 'teams', 'labels', 'environments', 'secretNames', 'branchProtection', 'topics', 'mergeOptions', 'likeRepo']);
const TOPIC = /^[a-z0-9][a-z0-9-]{0,49}$/;
const LIKE_REPO = /^(?:[A-Za-z0-9][A-Za-z0-9.-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** The default repository name pattern; `jobs.provision.namePattern` narrows it (for example `^acme/(svc|team)-[a-z0-9-]+$`, tested against `owner/name`). */
export const DEFAULT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export type SpecResult = { ok: true; spec: ProvisionSpec } | { ok: false; reason: string };

export interface SpecOptions {
  /** The playbook fields of the create (name, owner, visibility): the spec's defaults. A different value in the args is refused. */
  playbook?: Record<string, string | undefined>;
  /** `jobs.provision.namePattern`, tested against `owner/name`. Absent: the default name shape. */
  namePattern?: RegExp;
}

function list<T>(v: unknown, what: string, one: (x: unknown, i: number) => T | { err: string }): { ok: true; out: T[] } | { ok: false; reason: string } {
  if (v === undefined) return { ok: true, out: [] };
  if (!Array.isArray(v)) return { ok: false, reason: `${what} must be a list` };
  const out: T[] = [];
  for (let i = 0; i < v.length; i++) {
    const r = one(v[i], i);
    if (typeof r === 'object' && r !== null && 'err' in r && Object.keys(r).length === 1) return { ok: false, reason: `${what}[${i}]: ${(r as { err: string }).err}` };
    out.push(r as T);
  }
  return { ok: true, out };
}

export function parseProvisionSpec(input: Record<string, unknown>, opts: SpecOptions = {}): SpecResult {
  for (const k of Object.keys(input)) {
    if (!KEYS.has(k) && !OWNED.has(k)) return { ok: false, reason: `the provision spec has no field "${k.slice(0, 40)}" (it takes ${[...KEYS].join(', ')}; secret VALUES are never part of it)` };
  }
  const pb = opts.playbook ?? {};
  let owner = str(input.owner) ?? str(pb.owner);
  let host = str(input.host);
  if (owner && owner.includes('/')) {
    const parts = owner.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: `owner "${owner.slice(0, 60)}" must be "owner" or "host/owner"` };
    if (host && host !== parts[0]) return { ok: false, reason: `host ${host} and owner ${owner} name different hosts` };
    host = parts[0];
    owner = parts[1];
  }
  const name = str(input.name) ?? str(pb.name);
  if (!owner) return { ok: false, reason: 'the spec names no owner (organisation or user)' };
  if (!name) return { ok: false, reason: 'the spec names no repository name' };
  if (str(pb.name) && str(input.name) && str(pb.name)!.toLowerCase() !== name.toLowerCase()) return { ok: false, reason: `the action's name ${name}, but the playbook's is ${pb.name}` };
  if (!DEFAULT_NAME_PATTERN.test(name)) return { ok: false, reason: `repository name "${name.slice(0, 60)}" is not a plain repository name` };
  if (opts.namePattern && !opts.namePattern.test(`${owner}/${name}`)) return { ok: false, reason: `${owner}/${name} does not match the configured name pattern (${opts.namePattern.source})` };
  const vis = (str(input.visibility) ?? str(pb.visibility) ?? 'private').toLowerCase();
  if (vis !== 'private' && vis !== 'internal' && vis !== 'public') return { ok: false, reason: `visibility "${vis.slice(0, 20)}" must be private, internal or public` };
  if (str(pb.visibility) && str(input.visibility) && str(pb.visibility)!.toLowerCase() !== vis) return { ok: false, reason: `the action's visibility ${vis}, but the playbook's is ${pb.visibility}` };
  const description = str(input.description) ?? '';
  const teams = list<ProvisionSpec['teams'][number]>(input.teams, 'teams', (x) => {
    if (typeof x === 'string' && str(x)) return { name: x.trim(), permission: 'push' };
    if (!isObj(x)) return { err: 'a team is a name or {name, permission}' };
    for (const k of Object.keys(x)) if (k !== 'name' && k !== 'permission') return { err: `unknown field "${k.slice(0, 30)}"` };
    const n = str(x.name);
    if (!n || !SLUG.test(n)) return { err: 'a team needs a plain name' };
    const p = (str(x.permission) ?? 'push').toLowerCase();
    if (!(TEAM_PERMISSIONS as readonly string[]).includes(p)) return { err: `permission "${p.slice(0, 20)}" is not one of ${TEAM_PERMISSIONS.join(', ')}` };
    return { name: n, permission: p as TeamPermission };
  });
  if (!teams.ok) return teams;
  const labels = list<ProvisionSpec['labels'][number]>(input.labels, 'labels', (x) => {
    if (typeof x === 'string' && str(x) && SLUG.test(x.trim())) return { name: x.trim() };
    if (!isObj(x)) return { err: 'a label is a name or {name, color, description}' };
    for (const k of Object.keys(x)) if (k !== 'name' && k !== 'color' && k !== 'description') return { err: `unknown field "${k.slice(0, 30)}"` };
    const n = str(x.name);
    if (!n || !SLUG.test(n)) return { err: 'a label needs a plain name' };
    const c = str(x.color)?.replace(/^#/, '');
    if (c !== undefined && !/^[0-9a-fA-F]{6}$/.test(c)) return { err: 'a label colour is six hex digits' };
    return { name: n, ...(c ? { color: c } : {}), ...(str(x.description) ? { description: str(x.description)! } : {}) };
  });
  if (!labels.ok) return labels;
  const envs = list<string>(input.environments, 'environments', (x) => (typeof x === 'string' && SLUG.test(x.trim()) ? x.trim() : { err: 'an environment is a plain name' }));
  if (!envs.ok) return envs;
  const secrets = list<string>(input.secretNames, 'secretNames', (x) => (typeof x === 'string' && SECRET_NAME.test(x.trim()) ? x.trim() : { err: 'a secret NAME only (letters, digits, underscore); a value is never accepted' }));
  if (!secrets.ok) return secrets;
  let branchProtection: ProvisionSpec['branchProtection'];
  const bp = input.branchProtection;
  if (bp !== undefined && bp !== null && !(typeof bp === 'string' && bp.trim().toLowerCase() === 'none')) {
    if (!isObj(bp)) return { ok: false, reason: 'branchProtection is {branch, requiredReviews, requiredChecks} or "none"' };
    for (const k of Object.keys(bp)) if (k !== 'branch' && k !== 'requiredReviews' && k !== 'requiredChecks') return { ok: false, reason: `branchProtection: unknown field "${k.slice(0, 30)}"` };
    const rr = bp.requiredReviews === undefined ? 1 : bp.requiredReviews;
    if (typeof rr !== 'number' || !Number.isInteger(rr) || rr < 0 || rr > 6) return { ok: false, reason: 'branchProtection.requiredReviews is a whole number from 0 to 6' };
    const checks = list<string>(bp.requiredChecks, 'branchProtection.requiredChecks', (x) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, 100) : { err: 'a check name' }));
    if (!checks.ok) return checks;
    branchProtection = { branch: str(bp.branch) ?? 'main', requiredReviews: rr, requiredChecks: checks.out };
  }
  let topics: string[] | undefined;
  if (input.topics !== undefined) {
    const t = list<string>(input.topics, 'topics', (x) => (typeof x === 'string' && TOPIC.test(x.trim().toLowerCase()) ? x.trim().toLowerCase() : { err: 'a topic is lowercase letters, digits and dashes' }));
    if (!t.ok) return t;
    if (t.out.length > 20) return { ok: false, reason: 'topics: at most 20' };
    topics = [...new Set(t.out)];
  }
  let mergeOptions: MergeOptions | undefined;
  if (input.mergeOptions !== undefined) {
    const m = input.mergeOptions;
    if (!isObj(m)) return { ok: false, reason: `mergeOptions is {${MERGE_OPTION_KEYS.join(', ')}}, each true or false` };
    const out: MergeOptions = {};
    for (const [k, v] of Object.entries(m)) {
      if (!(MERGE_OPTION_KEYS as readonly string[]).includes(k)) return { ok: false, reason: `mergeOptions: unknown field "${k.slice(0, 30)}"` };
      if (typeof v !== 'boolean') return { ok: false, reason: `mergeOptions.${k} must be true or false` };
      out[k as keyof MergeOptions] = v;
    }
    mergeOptions = out;
  }
  let likeRepo: string | undefined;
  if (input.likeRepo !== undefined) {
    const l = str(input.likeRepo);
    if (!l || !LIKE_REPO.test(l)) return { ok: false, reason: 'likeRepo must be an existing repository as "owner/name" or "host/owner/name"' };
    const parts = l.split('/');
    const lHost = parts.length === 3 ? parts[0]! : host;
    if (parts.slice(-2).join('/').toLowerCase() === `${owner}/${name}`.toLowerCase() && (lHost ?? '') === (host ?? '')) return { ok: false, reason: 'likeRepo names the repository being created' };
    likeRepo = parts.length === 3 || !host ? l : `${host}/${l}`;
  }
  const spec: ProvisionSpec = {
    ...(host ? { host } : {}),
    owner,
    name,
    visibility: vis,
    description,
    teams: teams.out,
    labels: labels.out,
    environments: envs.out,
    secretNames: secrets.out,
    ...(branchProtection ? { branchProtection } : {}),
    ...(topics ? { topics } : {}),
    ...(mergeOptions ? { mergeOptions } : {}),
    ...(likeRepo ? { likeRepo, set: [...Object.keys(input).filter((k) => KEYS.has(k) && k !== 'likeRepo')] } : {}),
  };
  return { ok: true, spec };
}

/** The flat tool input J.O.B.S passes on for a validated spec (the same keys `parseProvisionSpec` reads). */
export const inputOfSpec = (s: ProvisionSpec): Record<string, unknown> => {
  // With `likeRepo`, only the keys that were SET travel on: a default (teams: [], visibility: private) must not read as "set" later, or the reference could never fill it.
  const keep = (k: string): boolean => !s.likeRepo || s.set === undefined || s.set.includes(k);
  const all: Record<string, unknown> = {
    ...(s.host ? { host: s.host } : {}),
    owner: s.owner,
    name: s.name,
    visibility: s.visibility,
    description: s.description,
    teams: s.teams,
    labels: s.labels,
    environments: s.environments,
    secretNames: s.secretNames,
    ...(s.branchProtection ? { branchProtection: s.branchProtection } : {}),
    ...(s.topics ? { topics: s.topics } : {}),
    ...(s.mergeOptions ? { mergeOptions: s.mergeOptions } : {}),
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(all)) if (k === 'owner' || k === 'name' || k === 'host' || keep(k)) out[k] = v;
  if (s.likeRepo) out.likeRepo = s.likeRepo;
  return out;
};

/** What the approval hash covers besides the spec: what the read found about the owner and the name. */
export interface ReadState {
  exists: boolean;
  visibility?: string;
  defaultBranch?: string;
}

const canon = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (isObj(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

/** One approval is tied to this: the spec plus the read state. A changed spec, or a repository that appeared (or went) since the read, is a different hash and asks again. */
export const approvalHash = (spec: ProvisionSpec, state: ReadState): string => createHash('sha256').update(canon({ spec, state })).digest('hex').slice(0, 24);

export const repoLabel = (s: Pick<ProvisionSpec, 'host' | 'owner' | 'name'>): string => `${s.host ? `${s.host}/` : ''}${s.owner}/${s.name}`;

/** The consent card text: every change before anything is created. */
export function approvalText(spec: ProvisionSpec, state: ReadState, like?: LikeInfo): string {
  const from = (field: string): string => (like?.copied.includes(field) ? ' [from likeRepo]' : '');
  const l = [
    `J.O.B.S wants to ${state.exists ? 'complete the setup of the existing repository' : 'CREATE the repository'} ${repoLabel(spec)}.`,
    state.exists ? `It exists already (${state.visibility ?? 'visibility unknown'}); only what is missing is added.` : `Visibility: ${spec.visibility.toUpperCase()}${spec.visibility === 'private' ? '' : ' (NOT private: approving confirms it)'}.${from('visibility')} It starts with an initial commit.`,
    `It is cloned next to your workspace and added to jobs.routing.repos.`,
    `Teams: ${spec.teams.map((t) => `${t.name} (${t.permission})`).join(', ') || 'none'}.${from('teams')}`,
    `Labels: ${spec.labels.map((t) => t.name).join(', ') || 'none'}.${from('labels')}`,
    `Environments: ${spec.environments.join(', ') || 'none'}.${from('environments')}`,
    ...(spec.topics?.length ? [`Topics: ${spec.topics.join(', ')}.${from('topics')}`] : []),
    ...(spec.mergeOptions ? [`Merge options: ${Object.entries(spec.mergeOptions).map(([k, v]) => `${k}=${v}`).join(', ')}.${from('merge options')}`] : []),
    `Secret names (never values; you set them): ${spec.secretNames.join(', ') || 'none'}.`,
    spec.branchProtection ? `Branch protection on ${spec.branchProtection.branch} (${spec.branchProtection.requiredReviews} review(s)${spec.branchProtection.requiredChecks.length ? `, checks ${spec.branchProtection.requiredChecks.join(', ')}` : ''}), applied last.${from('branch protection')}` : 'No branch protection is applied.',
    ...(like ? [`Settings copied from ${like.ref} (read-only; it is never changed): ${like.copied.join(', ') || 'none'}.`, ...like.notCopied.map((n) => `not copied: ${n.field}: ${n.why}`)] : []),
    'Nothing is ever deleted, renamed, transferred or made public by this.',
  ];
  return l.join('\n');
}
