// The production `ProvisionPort` over the person's own `gh` (through the injected CommandRunner). Create-only by construction: the argv builders (github/gh.ts) have no delete, rename,
// visibility-change, transfer or secret-write call, and this class reaches GitHub only through them. Reads of secrets list NAMES. `vscode`-free.

import { join } from 'node:path';
import type { CommandRunner } from '../wizard/ports.js';
import { provisionAddTeamArgs, provisionCreateEnvironmentArgs, provisionCreateLabelArgs, provisionCreateRepoArgs, provisionProtectionArgs, provisionReadArgs } from '../github/gh.js';
import type { ProvisionPort, RepoRef } from './executor.js';
import { provisionMergeOptionsArgs, provisionTopicsArgs } from './ghWrites.js';
import type { LikeRepoRead, Readable } from './likeRepo.js';
import type { MergeOptions } from './spec.js';

interface RepoJson {
  visibility?: string;
  private?: boolean;
  default_branch?: string;
  topics?: string[];
  allow_squash_merge?: boolean;
  allow_merge_commit?: boolean;
  allow_rebase_merge?: boolean;
  delete_branch_on_merge?: boolean;
}
const mergeOf = (j: RepoJson): MergeOptions => ({
  ...(typeof j.allow_squash_merge === 'boolean' ? { allowSquashMerge: j.allow_squash_merge } : {}),
  ...(typeof j.allow_merge_commit === 'boolean' ? { allowMergeCommit: j.allow_merge_commit } : {}),
  ...(typeof j.allow_rebase_merge === 'boolean' ? { allowRebaseMerge: j.allow_rebase_merge } : {}),
  ...(typeof j.delete_branch_on_merge === 'boolean' ? { deleteBranchOnMerge: j.delete_branch_on_merge } : {}),
});
const whyOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export interface GhProvisionDeps {
  runner: CommandRunner;
  /** Where clones go (the workspace root's folder), and where an existing clone is looked for. */
  cloneRoot: string;
  exists: (path: string) => Promise<boolean>;
  /** `jobs.routing.repos`: is the repo listed, and add it with its path. */
  routing: { has: (ref: RepoRef) => Promise<boolean>; add: (ref: RepoRef, path: string) => Promise<void> };
}

export class GhProvisionPort implements ProvisionPort {
  constructor(private readonly d: GhProvisionDeps) {}

  private async gh(ref: RepoRef | undefined, args: string[], what: string, okOn404 = false): Promise<string | undefined> {
    const r = await this.d.runner.run('gh', args);
    if (r.code === 0) return r.stdout;
    if (okOn404 && /404|Not Found/i.test(`${r.stderr}${r.stdout}`)) return undefined;
    throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().split(/\r?\n/)[0]?.slice(0, 200) ?? `exit ${r.code}`}`);
  }
  private json<T>(text: string | undefined): T | undefined {
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      return undefined;
    }
  }

  async getRepo(ref: RepoRef): Promise<{ url: string; visibility: string; defaultBranch?: string; description?: string; owner?: string; name?: string } | undefined> {
    const j = this.json<{ description?: string | null; name?: string; owner?: { login?: string }; html_url?: string; visibility?: string; private?: boolean; default_branch?: string }>(await this.gh(ref, provisionReadArgs(ref.host, `repos/${ref.owner}/${ref.name}`), 'reading the repository', true));
    if (!j) return undefined;
    return { url: j.html_url ?? '', visibility: j.visibility ?? (j.private ? 'private' : 'public'), ...(j.default_branch ? { defaultBranch: j.default_branch } : {}), ...(j.description ? { description: j.description } : {}), ...(j.owner?.login ? { owner: j.owner.login } : {}), ...(j.name ? { name: j.name } : {}) };
  }
  async createRepo(ref: RepoRef, o: { visibility: string; description: string }): Promise<{ url: string; defaultBranch: string }> {
    const me = this.json<{ login?: string }>(await this.gh(ref, provisionReadArgs(ref.host, 'user'), 'reading the signed-in user'))?.login;
    const asUser = !!me && me.toLowerCase() === ref.owner.toLowerCase();
    await this.gh(ref, provisionCreateRepoArgs(ref.host, ref.owner, ref.name, o.visibility, o.description, asUser), 'creating the repository');
    const made = await this.getRepo(ref);
    return { url: made?.url ?? '', defaultBranch: made?.defaultBranch ?? '' };
  }
  async findClone(ref: RepoRef): Promise<string | undefined> {
    const p = join(this.d.cloneRoot, ref.name);
    return (await this.d.exists(join(p, '.git'))) ? p : undefined;
  }
  async clone(ref: RepoRef): Promise<string> {
    const p = join(this.d.cloneRoot, ref.name);
    await this.gh(ref, ['repo', 'clone', `${ref.host ? `${ref.host}/` : ''}${ref.owner}/${ref.name}`, p], 'cloning the repository');
    return p;
  }
  routingHas = (ref: RepoRef): Promise<boolean> => this.d.routing.has(ref);
  routingAdd = (ref: RepoRef, path: string): Promise<void> => this.d.routing.add(ref, path);

  async listTeams(ref: RepoRef): Promise<{ name: string; permission: string }[]> {
    const j = this.json<{ name?: string; slug?: string; permission?: string }[]>(await this.gh(ref, provisionReadArgs(ref.host, `repos/${ref.owner}/${ref.name}/teams`), 'listing the teams')) ?? [];
    return j.map((t) => ({ name: t.slug ?? t.name ?? '', permission: t.permission ?? '' }));
  }
  async addTeam(ref: RepoRef, team: string, permission: string): Promise<void> {
    await this.gh(ref, provisionAddTeamArgs(ref.host, ref.owner, ref.name, team.toLowerCase().replace(/\s+/g, '-'), permission), `adding the team ${team}`);
  }
  async listLabels(ref: RepoRef): Promise<string[]> {
    return (this.json<{ name?: string }[]>(await this.gh(ref, provisionReadArgs(ref.host, `repos/${ref.owner}/${ref.name}/labels?per_page=100`), 'listing the labels')) ?? []).map((l) => l.name ?? '');
  }
  async createLabel(ref: RepoRef, label: { name: string; color?: string; description?: string }): Promise<void> {
    await this.gh(ref, provisionCreateLabelArgs(ref.host, ref.owner, ref.name, label), `creating the label ${label.name}`);
  }
  async listEnvironments(ref: RepoRef): Promise<string[]> {
    return (this.json<{ environments?: { name?: string }[] }>(await this.gh(ref, provisionReadArgs(ref.host, `repos/${ref.owner}/${ref.name}/environments`), 'listing the environments', true))?.environments ?? []).map((e) => e.name ?? '');
  }
  async createEnvironment(ref: RepoRef, name: string): Promise<void> {
    await this.gh(ref, provisionCreateEnvironmentArgs(ref.host, ref.owner, ref.name, name), `creating the environment ${name}`);
  }
  async listSecretNames(ref: RepoRef): Promise<string[]> {
    return (this.json<{ secrets?: { name?: string }[] }>(await this.gh(ref, provisionReadArgs(ref.host, `repos/${ref.owner}/${ref.name}/actions/secrets`), 'listing the secret names', true))?.secrets ?? []).map((s) => s.name ?? '');
  }
  async hasProtection(ref: RepoRef, branch: string): Promise<boolean> {
    return (await this.gh(ref, provisionReadArgs(ref.host, `repos/${ref.owner}/${ref.name}/branches/${encodeURIComponent(branch)}/protection`), 'reading the branch protection', true)) !== undefined;
  }
  async setProtection(ref: RepoRef, p: { branch: string; requiredReviews: number; requiredChecks: string[] }): Promise<void> {
    await this.gh(ref, provisionProtectionArgs(ref.host, ref.owner, ref.name, p), `protecting ${p.branch}`);
  }
  // ---- topics and merge options of a repository J.O.B.S created, and `likeRepo`'s read-only side ----------------------------------------------------------------------
  async getSettings(ref: RepoRef): Promise<{ topics: string[]; mergeOptions: MergeOptions }> {
    const j = this.json<RepoJson>(await this.gh(ref, provisionReadArgs(ref.host, `repos/${ref.owner}/${ref.name}`), 'reading the repository settings'));
    // An empty or unreadable answer is NOT "no topics": the caller PUTs the union of what it read and what it wants, and topics are replaced by that PUT.
    if (!j || !Array.isArray(j.topics)) throw new Error('reading the repository settings failed: GitHub answered with no topics list, so the topics were not touched');
    return { topics: j.topics, mergeOptions: mergeOf(j) };
  }
  async setTopics(ref: RepoRef, topics: string[]): Promise<void> {
    await this.gh(ref, provisionTopicsArgs(ref.host, ref.owner, ref.name, topics), 'setting the topics');
  }
  async setMergeOptions(ref: RepoRef, m: MergeOptions): Promise<void> {
    await this.gh(ref, provisionMergeOptionsArgs(ref.host, ref.owner, ref.name, m), 'setting the merge options');
  }

  /** Reads the settings of the REFERENCE repository (`likeRepo`). Reads only. Each field is a value or the reason the account could not read it; a missing reference is `found: false`. */
  async readSettings(ref: RepoRef): Promise<LikeRepoRead> {
    const none = (why: string): Readable<never> => ({ ok: false, why });
    const attempt = async <T,>(what: string, f: () => Promise<T>): Promise<Readable<T>> => {
      try {
        return { ok: true, value: await f() };
      } catch (err) {
        return none(`${what}: ${whyOf(err)}`);
      }
    };
    let repo: RepoJson | undefined;
    try {
      repo = this.json<RepoJson>(await this.gh(ref, provisionReadArgs(ref.host, `repos/${ref.owner}/${ref.name}`), 'reading the reference repository', true));
    } catch (err) {
      return { found: false, whyNot: whyOf(err), visibility: none('unread'), defaultBranch: none('unread'), topics: none('unread'), mergeOptions: none('unread'), protection: none('unread'), teams: none('unread'), labels: none('unread'), environments: none('unread') };
    }
    if (!repo) return { found: false, whyNot: 'GitHub answers not found', visibility: none('unread'), defaultBranch: none('unread'), topics: none('unread'), mergeOptions: none('unread'), protection: none('unread'), teams: none('unread'), labels: none('unread'), environments: none('unread') };
    const branch = repo.default_branch;
    const visibility: Readable<string> = repo.visibility || typeof repo.private === 'boolean' ? { ok: true, value: repo.visibility ?? (repo.private ? 'private' : 'public') } : none('GitHub did not state it');
    return {
      found: true,
      visibility,
      defaultBranch: branch ? { ok: true, value: branch } : none('GitHub did not state it'),
      topics: Array.isArray(repo.topics) ? { ok: true, value: repo.topics } : none('GitHub did not return topics for this account'),
      mergeOptions: { ok: true, value: mergeOf(repo) },
      protection: branch
        ? await attempt('branch protection', async () => {
            const j = this.json<{ required_pull_request_reviews?: { required_approving_review_count?: number }; required_status_checks?: { contexts?: string[] } }>(
              await this.gh(ref, provisionReadArgs(ref.host, `repos/${ref.owner}/${ref.name}/branches/${encodeURIComponent(branch)}/protection`), 'reading the branch protection', true),
            );
            return j ? { requiredReviews: j.required_pull_request_reviews?.required_approving_review_count ?? 0, requiredChecks: j.required_status_checks?.contexts ?? [] } : undefined;
          })
        : none('the default branch is unknown'),
      teams: await attempt('team permissions', () => this.listTeams(ref)),
      labels: await attempt('labels', async () =>
        (this.json<{ name?: string; color?: string; description?: string | null }[]>(await this.gh(ref, provisionReadArgs(ref.host, `repos/${ref.owner}/${ref.name}/labels?per_page=100`), 'listing the labels')) ?? [])
          .filter((l) => !!l.name)
          .map((l) => ({ name: l.name!, ...(l.color ? { color: l.color } : {}), ...(l.description ? { description: l.description } : {}) })),
      ),
      environments: await attempt('environments', () => this.listEnvironments(ref)),
    };
  }
}
