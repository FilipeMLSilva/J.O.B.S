// The FIXED, idempotent repository executor. The Developer never runs it: J.O.B.S validates the action against the plan, asks the person (devActionPorts.ts), then runs this. In
// this order: (1) create the repository with an initial commit (PRIVATE unless the plan said otherwise and the person confirmed); (2) clone it and add it to jobs.routing.repos; (3) teams,
// labels, environments; (4) secret NAMES only (a missing one is a Needs-you item: no value is ever read or written, and the port has no call that could); (5) branch protection LAST.
// There is no delete, rename, visibility-change or transfer operation in the port. Every step reads the current state first and does only what is missing, so a re-run is a no-op; each
// step is recorded; a failed step stops the run and the result names what exists. `vscode`-free; the GitHub side is a port, so tests use a fake.

import { assertRunId, PROVENANCE_TEXT } from '../provenance/marker.js';
import type { ActionRecorder } from '../runner/record.js';
import type { LikeRepoRead } from './likeRepo.js';
import { repoLabel, type MergeOptions, type ProvisionSpec } from './spec.js';

export interface RepoRef {
  host?: string | undefined;
  owner: string;
  name: string;
}

/** The ONLY GitHub operations the executor can reach. No delete, rename, visibility change, transfer, or secret write exists here. */
export interface ProvisionPort {
  /** What GitHub says the repository is: R1 compares it with the spec after a create, and before completing an existing one. */
  getRepo(ref: RepoRef): Promise<{ url: string; visibility: string; defaultBranch?: string; description?: string; owner?: string; name?: string } | undefined>;
  /** Creates with an initial commit (auto_init). `visibility` is the one the executor was allowed. */
  createRepo(ref: RepoRef, o: { visibility: string; description: string }): Promise<{ url: string; defaultBranch: string }>;
  findClone(ref: RepoRef): Promise<string | undefined>;
  clone(ref: RepoRef): Promise<string>;
  routingHas(ref: RepoRef): Promise<boolean>;
  routingAdd(ref: RepoRef, path: string): Promise<void>;
  listTeams(ref: RepoRef): Promise<{ name: string; permission: string }[]>;
  addTeam(ref: RepoRef, team: string, permission: string): Promise<void>;
  listLabels(ref: RepoRef): Promise<string[]>;
  createLabel(ref: RepoRef, label: { name: string; color?: string; description?: string }): Promise<void>;
  listEnvironments(ref: RepoRef): Promise<string[]>;
  createEnvironment(ref: RepoRef, name: string): Promise<void>;
  /** Names only. */
  listSecretNames(ref: RepoRef): Promise<string[]>;
  hasProtection(ref: RepoRef, branch: string): Promise<boolean>;
  setProtection(ref: RepoRef, p: { branch: string; requiredReviews: number; requiredChecks: string[] }): Promise<void>;
  /** optional: the repository's own topics and merge options as they are now (read before a write, so a re-run is a no-op). Absent: the settings step is skipped, with a note. */
  getSettings?(ref: RepoRef): Promise<{ topics: string[]; mergeOptions: MergeOptions }>;
  /** optional: the caller passes the UNION of the existing and the wanted topics (topics are only ever added). */
  setTopics?(ref: RepoRef, topics: string[]): Promise<void>;
  setMergeOptions?(ref: RepoRef, m: MergeOptions): Promise<void>;
  /** optional: `likeRepo`'s read side (provision/likeRepo.ts). Reads only. */
  readSettings?(ref: RepoRef): Promise<LikeRepoRead>;
}

export type StepStatus = 'created' | 'existed' | 'skipped' | 'failed' | 'needs-you';
export interface StepResult {
  step: string;
  status: StepStatus;
  detail: string;
}

export interface ProvisionResult {
  ok: boolean;
  repo: string;
  url?: string;
  steps: StepResult[];
  /** What exists on GitHub or locally when the run ended (names), so a stop can say it. */
  exists: string[];
  /** What the person still has to do. */
  needsYou: string[];
  /** What the spec asked for and was skipped. */
  skipped: string[];
  text: string;
}

export interface ProvisionOptions {
  port: ProvisionPort;
  /** For the provenance marker in the repository description. */
  runId: string;
  /** The ticket key: an existing repo carrying the J.O.B.S marker of a run for THIS ticket (`<ticket>-...`) is also ours. */
  ticket?: string | undefined;
  /** The person confirmed a visibility other than private (the approval card said so). Without it only private is ever created. */
  confirmedVisibility?: boolean;
  record?: ActionRecorder | undefined;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const lc = (s: string): string => s.toLowerCase();

/** An existing repo is ours only when its description carries the J.O.B.S marker of THIS run, or of a run for this ticket (run id `<ticket>-...`). */
function createdByJobs(description: string | undefined, runId: string, ticket: string | undefined): boolean {
  for (const m of (description ?? '').matchAll(/Written by J\.O\.B\.S — run ([A-Za-z0-9_.-]{1,64})/g)) {
    const id = m[1]!;
    if (id === runId) return true;
    if (ticket && lc(id).startsWith(`${lc(ticket.trim())}-`)) return true;
  }
  return false;
}

/** What differs between what GitHub reports and the spec (visibility, owner, name). Empty when it matches. */
function differences(spec: ProvisionSpec, got: { visibility: string; owner?: string | undefined; name?: string | undefined } | undefined): string[] {
  if (!got) return ['GitHub does not show the repository'];
  const out: string[] = [];
  if (lc(got.visibility) !== lc(spec.visibility)) out.push(`GitHub has it ${got.visibility.toUpperCase()}; the spec says ${spec.visibility}`);
  if (got.owner !== undefined && lc(got.owner) !== lc(spec.owner)) out.push(`GitHub has the owner ${got.owner}; the spec says ${spec.owner}`);
  if (got.name !== undefined && lc(got.name) !== lc(spec.name)) out.push(`GitHub has the name ${got.name}; the spec says ${spec.name}`);
  return out;
}

export async function runProvision(spec: ProvisionSpec, o: ProvisionOptions): Promise<ProvisionResult> {
  const ref: RepoRef = { host: spec.host, owner: spec.owner, name: spec.name };
  const label = repoLabel(spec);
  const steps: StepResult[] = [];
  const exists: string[] = [];
  const needsYou: string[] = [];
  const skipped: string[] = [];
  let url: string | undefined;
  const finish = (ok: boolean): ProvisionResult => {
    const head = ok ? `Provisioned ${label}${url ? ` (${url})` : ''}.` : `Provision of ${label} STOPPED.`;
    const lines = [head, ...steps.map((s) => `- ${s.step}: ${s.status}${s.detail ? ` (${s.detail})` : ''}`)];
    if (!ok) lines.push(`What exists now: ${exists.length ? exists.join(', ') : 'nothing'}.`);
    if (needsYou.length) lines.push(`Needs you: ${needsYou.join('; ')}.`);
    return { ok, repo: label, ...(url ? { url } : {}), steps, exists, needsYou, skipped, text: lines.join('\n') };
  };
  const note = async (s: StepResult): Promise<void> => {
    steps.push(s);
    if (s.status === 'skipped') skipped.push(`${s.step}${s.detail ? `: ${s.detail}` : ''}`);
    try {
      await o.record?.append({ action: `provision:${s.step}`, inputs: `${label} ${s.step}`, tool: 'jobs_provisionRepo', outcome: s.status === 'failed' ? 'error' : 'ok', result: `${s.status}${s.detail ? `: ${s.detail}` : ''}` });
    } catch {
      /* the record never stops a run */
    }
  };
  const stop = async (step: string, err: unknown): Promise<ProvisionResult> => {
    await note({ step, status: 'failed', detail: message(err) });
    needsYou.push(`${step} failed (${message(err)}); fix it and ask again: the run continues from what is missing`);
    return finish(false);
  };

  if (spec.visibility !== 'private' && !o.confirmedVisibility) {
    await note({ step: 'repository', status: 'failed', detail: `${spec.visibility} needs the person's explicit confirmation; nothing was created` });
    needsYou.push(`confirm ${spec.visibility} visibility, or ask for private`);
    return finish(false);
  }
  let marker: string;
  try {
    marker = `${PROVENANCE_TEXT} — run ${assertRunId(o.runId)}`;
  } catch (err) {
    await note({ step: 'repository', status: 'failed', detail: message(err) });
    return finish(false);
  }
  const p = o.port;

  // R1: stop before any further step on a repository that does not match the spec; the run does not continue on it.
  const mismatch = async (diff: string[]): Promise<ProvisionResult> => {
    const text = diff.join('; ');
    await note({ step: 'repository', status: 'failed', detail: `${text}; nothing further was done` });
    needsYou.push(`${label}: ${text}. The run stopped before any further step; fix the repository (or remove it) and ask again`);
    return finish(false);
  };

  // 1. the repository, with an initial commit
  try {
    const found = await p.getRepo(ref);
    if (found) {
      if (!createdByJobs(found.description, o.runId, o.ticket)) {
        const why = 'repo exists and was not created by J.O.B.S';
        await note({ step: 'repository', status: 'failed', detail: `${why}; nothing was changed` });
        needsYou.push(`${label}: ${why} (its description has no J.O.B.S marker for this ticket or run). J.O.B.S never modifies a repository it did not create; use another name or set it up yourself`);
        return finish(false);
      }
      url = found.url;
      exists.push(`repository ${label}`);
      const diff = differences(spec, found);
      if (diff.length) return mismatch(diff);
      await note({ step: 'repository', status: 'existed', detail: found.visibility });
    } else {
      const made = await p.createRepo(ref, { visibility: spec.visibility, description: [spec.description.slice(0, Math.max(0, 340 - marker.length - 3)), marker].filter(Boolean).join(' | ') });
      url = made.url;
      exists.push(`repository ${label}`);
      // R1: read it back. A field GitHub silently ignored must never pass; the outcome below is what GitHub says, not the spec.
      const back = await p.getRepo(ref);
      const diff = differences(spec, back);
      if (diff.length || !back) return mismatch(diff);
      const branch = back.defaultBranch || made.defaultBranch;
      if (!branch) throw new Error('the new repository has no default branch');
      await note({ step: 'repository', status: 'created', detail: `${back.visibility}, default branch ${branch}` });
    }
  } catch (err) {
    return stop('repository', err);
  }

  // 2. clone, then jobs.routing.repos
  let path: string | undefined;
  try {
    path = await p.findClone(ref);
    if (path) await note({ step: 'clone', status: 'existed', detail: '' });
    else {
      path = await p.clone(ref);
      await note({ step: 'clone', status: 'created', detail: '' });
    }
    exists.push(`clone ${path}`);
  } catch (err) {
    return stop('clone', err);
  }
  try {
    if (await p.routingHas(ref)) await note({ step: 'routing', status: 'existed', detail: 'jobs.routing.repos' });
    else {
      await p.routingAdd(ref, path);
      await note({ step: 'routing', status: 'created', detail: 'jobs.routing.repos' });
    }
    exists.push('jobs.routing.repos entry');
  } catch (err) {
    return stop('routing', err);
  }

  // 3a. topics and merge options (the copy of a `likeRepo`, or the plan's own). Topics are only added; merge options set only the keys given.
  if (spec.topics?.length || (spec.mergeOptions && Object.keys(spec.mergeOptions).length > 0)) {
    try {
      if (!p.getSettings) {
        await note({ step: 'settings', status: 'skipped', detail: 'this GitHub port cannot read or set topics and merge options' });
      } else {
        const cur = await p.getSettings(ref);
        if (spec.topics?.length) {
          const haveT = new Set(cur.topics.map(lc));
          const missingT = spec.topics.filter((t) => !haveT.has(lc(t)));
          if (missingT.length === 0) await note({ step: 'topics', status: 'existed', detail: spec.topics.join(', ') });
          else if (!p.setTopics) await note({ step: 'topics', status: 'skipped', detail: 'this GitHub port cannot set topics' });
          else {
            await p.setTopics(ref, [...cur.topics, ...missingT]);
            await note({ step: 'topics', status: 'created', detail: missingT.join(', ') });
          }
        }
        if (spec.mergeOptions && Object.keys(spec.mergeOptions).length > 0) {
          const wanted = spec.mergeOptions;
          const differs = (Object.keys(wanted) as (keyof MergeOptions)[]).filter((k) => cur.mergeOptions[k] !== wanted[k]);
          if (differs.length === 0) await note({ step: 'merge options', status: 'existed', detail: '' });
          else if (!p.setMergeOptions) await note({ step: 'merge options', status: 'skipped', detail: 'this GitHub port cannot set merge options' });
          else {
            await p.setMergeOptions(ref, wanted);
            await note({ step: 'merge options', status: 'created', detail: differs.join(', ') });
          }
        }
      }
    } catch (err) {
      return stop('settings', err);
    }
  }

  // 3. teams, labels, environments
  try {
    const have = new Set((await p.listTeams(ref)).map((t) => lc(t.name)));
    for (const t of spec.teams) {
      if (have.has(lc(t.name))) await note({ step: `team ${t.name}`, status: 'existed', detail: '' });
      else {
        await p.addTeam(ref, t.name, t.permission);
        await note({ step: `team ${t.name}`, status: 'created', detail: t.permission });
      }
      exists.push(`team ${t.name}`);
    }
  } catch (err) {
    return stop('teams', err);
  }
  try {
    const have = new Set((await p.listLabels(ref)).map(lc));
    for (const l of spec.labels) {
      if (have.has(lc(l.name))) await note({ step: `label ${l.name}`, status: 'existed', detail: '' });
      else {
        await p.createLabel(ref, l);
        await note({ step: `label ${l.name}`, status: 'created', detail: '' });
      }
      exists.push(`label ${l.name}`);
    }
  } catch (err) {
    return stop('labels', err);
  }
  try {
    const have = new Set((await p.listEnvironments(ref)).map(lc));
    for (const e of spec.environments) {
      if (have.has(lc(e))) await note({ step: `environment ${e}`, status: 'existed', detail: '' });
      else {
        await p.createEnvironment(ref, e);
        await note({ step: `environment ${e}`, status: 'created', detail: '' });
      }
      exists.push(`environment ${e}`);
    }
  } catch (err) {
    return stop('environments', err);
  }

  // 4. secret NAMES only: compared, never written. A missing name is the person's to set.
  try {
    const have = new Set((await p.listSecretNames(ref)).map(lc));
    for (const n of spec.secretNames) {
      if (have.has(lc(n))) await note({ step: `secret ${n}`, status: 'existed', detail: 'name present' });
      else {
        await note({ step: `secret ${n}`, status: 'needs-you', detail: 'name missing; J.O.B.S never writes a value' });
        needsYou.push(`set the value of secret ${n} (J.O.B.S never reads or writes secret values)`);
      }
    }
  } catch (err) {
    return stop('secrets', err);
  }

  // 5. branch protection, LAST
  if (!spec.branchProtection) await note({ step: 'branch protection', status: 'skipped', detail: 'the plan names none' });
  else {
    try {
      const b = spec.branchProtection;
      if (await p.hasProtection(ref, b.branch)) await note({ step: 'branch protection', status: 'existed', detail: b.branch });
      else {
        await p.setProtection(ref, b);
        await note({ step: 'branch protection', status: 'created', detail: b.branch });
      }
      exists.push(`branch protection on ${b.branch}`);
    } catch (err) {
      return stop('branch protection', err);
    }
  }
  return finish(true);
}
