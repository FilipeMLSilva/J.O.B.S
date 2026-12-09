// `likeRepo`. A spec may name an EXISTING repository (read-only); its readable settings fill the fields the spec leaves UNSET. A field the person (or the playbook) set always wins.
// Readable settings: visibility, default branch, topics, merge options, branch protection of the default branch, team permissions, labels, environment names. Only reads happen here, through the
// port's `readSettings` (provision/ghPort.ts, over the existing gh read argv). A field the account cannot read is reported as "not copied: <why>", never guessed. A wider visibility than private is
// never copied (the hardline: public only by the person's explicit word). The approval card lists what came from the reference (spec.ts `approvalText`). `vscode`-free.

import type { RepoRef } from './executor.js';
import type { LikeInfo, MergeOptions, ProvisionSpec, TeamPermission } from './spec.js';
import { TEAM_PERMISSIONS } from './spec.js';

/** One setting as the account could read it: a value, or why not. */
export type Readable<T> = { ok: true; value: T } | { ok: false; why: string };

export interface LikeRepoRead {
  /** False: the reference does not exist or the account cannot see it (`whyNot` says). Nothing else is read then. */
  found: boolean;
  whyNot?: string;
  visibility: Readable<string>;
  defaultBranch: Readable<string>;
  topics: Readable<string[]>;
  mergeOptions: Readable<MergeOptions>;
  /** `undefined` value: the reference has no protection on its default branch. */
  protection: Readable<{ requiredReviews: number; requiredChecks: string[] } | undefined>;
  teams: Readable<{ name: string; permission: string }[]>;
  labels: Readable<{ name: string; color?: string; description?: string }[]>;
  environments: Readable<string[]>;
}

/** The read side the fill needs. `GhProvisionPort` implements it over `gh`; a test uses a fake. Reads only: there is no write here. */
export interface LikeRepoSource {
  readSettings(ref: RepoRef): Promise<LikeRepoRead>;
}

/** `owner/name` or `host/owner/name` (a spec's `likeRepo`) as a repo reference. The spec's own host is the default. */
export function likeRef(likeRepo: string, specHost: string | undefined): RepoRef {
  const parts = likeRepo.split('/');
  if (parts.length === 3) return { host: parts[0]!, owner: parts[1]!, name: parts[2]! };
  return { host: specHost, owner: parts[0]!, name: parts[1]! };
}

export type LikeResult = { ok: true; spec: ProvisionSpec; like: LikeInfo } | { ok: false; reason: string };

/** Fills the UNSET fields of `spec` from its `likeRepo`. A spec with no `likeRepo` comes back unchanged (with no `like`). */
export async function applyLikeRepo(spec: ProvisionSpec, source: Partial<LikeRepoSource> | undefined): Promise<LikeResult> {
  if (!spec.likeRepo) return { ok: true, spec, like: { ref: '', copied: [], notCopied: [] } };
  if (!source?.readSettings) return { ok: false, reason: `likeRepo ${spec.likeRepo} is named, but no way to read it is wired in this window, so nothing was asked or created` };
  const ref = likeRef(spec.likeRepo, spec.host);
  let read: LikeRepoRead;
  try {
    read = await source.readSettings(ref);
  } catch (err) {
    return { ok: false, reason: `likeRepo ${spec.likeRepo} could not be read (${(err instanceof Error ? err.message : String(err)).slice(0, 200)}), so nothing was asked or created` };
  }
  if (!read.found) return { ok: false, reason: `likeRepo ${spec.likeRepo} was not found or this account cannot see it${read.whyNot ? ` (${read.whyNot})` : ''}; name a reference it can read` };

  const set = new Set(spec.set ?? []);
  const copied: string[] = [];
  const notCopied: LikeInfo['notCopied'] = [];
  const out: ProvisionSpec = { ...spec };
  const take = <T>(field: string, key: string, r: Readable<T>, apply: (v: T) => boolean): void => {
    if (set.has(key)) return; // the person's own value wins, so the reference is not even consulted for it
    if (!r.ok) {
      notCopied.push({ field, why: r.why });
      return;
    }
    if (apply(r.value)) copied.push(field);
  };

  take('visibility', 'visibility', read.visibility, (v) => {
    if (v.toLowerCase() !== 'private') {
      notCopied.push({ field: 'visibility', why: `the reference is ${v.toLowerCase()}; a wider visibility than private is never copied (say it in the spec if you want it)` });
      return false;
    }
    out.visibility = 'private';
    return true;
  });
  take('topics', 'topics', read.topics, (v) => {
    if (v.length === 0) return false;
    out.topics = [...v];
    return true;
  });
  take('merge options', 'mergeOptions', read.mergeOptions, (v) => {
    if (Object.keys(v).length === 0) return false;
    out.mergeOptions = { ...v };
    return true;
  });
  take('teams', 'teams', read.teams, (v) => {
    const teams = v.filter((t): t is { name: string; permission: TeamPermission } => !!t.name && (TEAM_PERMISSIONS as readonly string[]).includes(t.permission));
    if (teams.length === 0) return false;
    out.teams = teams.map((t) => ({ name: t.name, permission: t.permission }));
    return true;
  });
  take('labels', 'labels', read.labels, (v) => {
    if (v.length === 0) return false;
    out.labels = v.map((l) => ({ name: l.name, ...(l.color ? { color: l.color } : {}), ...(l.description ? { description: l.description } : {}) }));
    return true;
  });
  take('environments', 'environments', read.environments, (v) => {
    if (v.length === 0) return false;
    out.environments = [...v];
    return true;
  });
  take('branch protection', 'branchProtection', read.protection, (v) => {
    if (!v) return false;
    // The default branch of the reference names the branch to protect (the new repository starts on GitHub's default, applied LAST).
    out.branchProtection = { branch: read.defaultBranch.ok ? read.defaultBranch.value : 'main', requiredReviews: v.requiredReviews, requiredChecks: [...v.requiredChecks] };
    return true;
  });
  if (!read.defaultBranch.ok && !set.has('branchProtection')) notCopied.push({ field: 'default branch', why: read.defaultBranch.why });
  return { ok: true, spec: out, like: { ref: spec.likeRepo, copied, notCopied } };
}
