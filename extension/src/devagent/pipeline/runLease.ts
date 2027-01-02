// A run's position survives the window that ran it. Each window keeps a LEASE
// per run it owns (a small file, refreshed while the run lives, removed when it ends). A run the work ledger still shows as running, or waiting at a
// pipeline question, with no live lease and nothing running in this window, was interrupted (the window was reloaded, closed or crashed): its row
// becomes Stopped, with where it was, and the person resumes it from there, or lets it go. A run another window still owns keeps its fresh lease and
// is never touched. The pure part decides; the file store is a thin port.

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface RunLease {
  key: string;
  /** The window (extension host) that owns the run. */
  owner: string;
  pid: number;
  /** Last refreshed. */
  at: number;
}

export interface LeaseStore {
  put(key: string): void;
  drop(key: string): void;
  read(key: string): RunLease | undefined;
  /** This window's owner id, so a lease of another window can be told from its own. */
  readonly owner?: string;
  /** Like `read`, but a lease file that exists and cannot be read (caught half-written) is 'unknown', not 'no lease': the caller re-reads later, never decides on it. */
  probe?(key: string): RunLease | 'unknown' | undefined;
}

/** How often an owner refreshes its leases, and how old a lease may be before its run counts as interrupted. */
export const LEASE_HEARTBEAT_MS = 30_000;
export const LEASE_FRESH_MS = 3 * LEASE_HEARTBEAT_MS;

/** The pipeline questions a run waits at (devagent/pipeline/gates.ts): a run waiting there is waiting on its own process, which a reload ends. */
const RUN_GATES: ReadonlySet<string> = new Set(['planning', 'validation', 'docs', 'commit-push', 'git-commit', 'push', 'docs-commit', 'pr', 'repo', 'tests', 'dispute', 'self-review', 'steps-open', 'own-question']);

export interface RunRecordLike {
  kind: string;
  key?: string;
  /** The run's milestones: set only by a pipeline run when it starts (ad-hoc work promoted to a ticket has none until a pipeline runs it). */
  steps?: readonly unknown[];
  status: 'running' | 'waiting' | 'done' | 'failed';
  gate?: string;
  stage?: string;
  updatedAt: number;
}

/**
 * The runs the ledger shows as live that nothing runs any more. `live`: a run of this window (it owns its lease). `graceMs`: a record changed this recently
 * is left alone (a run that is starting has not written its lease yet). Pure.
 */
export function interruptedRuns(records: readonly RunRecordLike[], lease: (key: string) => RunLease | 'unknown' | undefined, live: (key: string) => boolean, now: number, graceMs = LEASE_FRESH_MS, sleptMs = 0): { key: string; stage?: string; gate?: string }[] {
  // the host was suspended (laptop sleep, a long stall): every owner's heartbeat is late by the same time, so nothing can be called interrupted yet
  if (sleptMs > 2 * LEASE_HEARTBEAT_MS) return [];
  const out: { key: string; stage?: string; gate?: string }[] = [];
  for (const r of records) {
    if (r.kind !== 'run' || !r.key || !r.steps?.length) continue;
    const atGate = r.status === 'waiting' && !!r.gate && RUN_GATES.has(r.gate.trim().toLowerCase());
    if (r.status !== 'running' && !atGate) continue;
    if (live(r.key) || now - r.updatedAt < graceMs) continue;
    const l = lease(r.key);
    if (l === 'unknown') continue; // a lease file that cannot be read now is "unknown, look again at the next sweep", never "interrupted"
    if (l && now - l.at < LEASE_FRESH_MS) continue;
    out.push({ key: r.key, ...(r.stage ? { stage: r.stage } : {}), ...(atGate ? { gate: r.gate! } : {}) });
  }
  return out;
}

/** What the interrupted run's row says. */
export function interruptedText(r: { stage?: string; gate?: string }): string {
  const where = r.gate ? `waiting for your answer at ${r.gate}` : r.stage ? `at ${r.stage}` : 'under way';
  return `Interrupted: the window that ran it was reloaded or closed while it was ${where}. Resume runs it again from there (the worktree, the research and an approved plan are kept); or let it go.`;
}

/** The leases as files, one per ticket, in `<storage>/run-leases`. A file that exists but cannot be read is 'unknown' (probe), never a verdict. */
export class FileLeaseStore implements LeaseStore {
  constructor(
    private readonly dir: string,
    readonly owner: string,
    private readonly now: () => number = Date.now,
  ) {}

  private file(key: string): string {
    return path.join(this.dir, `${key.toUpperCase().replace(/[^A-Z0-9_-]/g, '_')}.json`);
  }

  put(key: string): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const lease: RunLease = { key: key.toUpperCase(), owner: this.owner, pid: process.pid, at: this.now() };
      // temp file + rename: a reader in another window never sees a half-written lease
      const tmp = `${this.file(key)}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(lease));
      try {
        fs.renameSync(tmp, this.file(key));
      } catch {
        fs.writeFileSync(this.file(key), JSON.stringify(lease)); // a reader holds the target open (Windows): write in place
        fs.rmSync(tmp, { force: true });
      }
    } catch {
      // a lease that cannot be written only means another window may call the run interrupted after a while; the run itself goes on
    }
  }

  drop(key: string): void {
    try {
      const l = this.read(key);
      if (!l || l.owner === this.owner) fs.rmSync(this.file(key), { force: true });
    } catch {
      // already gone
    }
  }

  read(key: string): RunLease | undefined {
    const l = this.probe(key);
    return l === 'unknown' ? undefined : l;
  }

  probe(key: string): RunLease | 'unknown' | undefined {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file(key), 'utf8');
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'unknown';
    }
    try {
      const v = JSON.parse(raw) as RunLease;
      return v && typeof v.at === 'number' && typeof v.owner === 'string' ? v : 'unknown';
    } catch {
      return 'unknown';
    }
  }
}
