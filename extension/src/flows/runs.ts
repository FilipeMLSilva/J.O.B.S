// The runs of the flows on the disk, shared by every window of this PC. One file per run (`<storage>/flows/runs/<run>.jsonl`): the flow as it was when the
// run started, then one line per thing that happened. Beside it, who carries it now. What it promises:
//   - one window at a time carries a run. Each time it changes hands the number goes up, and a line written under an older number is not read: a window that
//     slept through the change cannot spoil what the next one did;
//   - a line is on the disk, not in a buffer, when `write` returns; a line torn by a crash is skipped and never glued to the next one;
//   - nothing secret is kept: a line is masked on its way in, and what was kept is what the run goes on with.
// Free of `vscode`.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { retry, withLock } from '../fileLock.js';
import { LEASE_FRESH_MS } from '../devagent/pipeline/runLease.js';
import { maskSecrets } from '../record/masking.js';
import { AT_ONCE } from './file.js';
import type { Line } from './state.js';
import type { FlowFile } from './types.js';

export type StartLine = Extract<Line, { t: 'start' }>;

/** A run as it stands on the disk. */
export interface KeptRun {
  run: string;
  flow: FlowFile;
  lines: Line[];
}

/** A run this window carries. */
export interface Held extends KeptRun {
  /** Resolves with the line as it was kept. Throws `Lost` when another window goes on with the run. */
  write(line: Line): Promise<Line>;
  /** Says it is still alive. False: another window has it now. */
  beat(): Promise<boolean>;
  free(): Promise<void>;
}

export class Lost extends Error {
  constructor() {
    super('another window goes on with this run');
  }
}

export type Begun = { run: string } | { not: string };

interface Owner {
  by: string;
  n: number;
  at: number;
}

/** Runs that ended are kept this long, and this many. */
const KEPT_MS = 30 * 86_400_000;
const KEPT = 300;
const HOUR = 3_600_000;
/** So many may wait for their turn in one flow. More is something that starts it in a circle. */
const IN_LINE = 100;
const RUN = /^[a-z0-9][a-z0-9-]{0,120}$/;

const isOver = (r: KeptRun): boolean => r.lines.some((l) => l.t === 'over');
const turnOf = (r: Pick<KeptRun, 'lines'>): number | undefined => r.lines.find((l) => l.t === 'turn')?.at;
/** It waits in the line: the flow has not had room for it yet. */
export const inLine = (r: KeptRun): boolean => turnOf(r) === undefined && !isOver(r);
/** `readRun` gives no run without its start. */
export const startOf = (r: Pick<KeptRun, 'lines'>): StartLine => r.lines[0] as StartLine;

const masked = (v: unknown): unknown =>
  typeof v === 'string' ? maskSecrets(v) : Array.isArray(v) ? v.map(masked) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, masked(x)])) : v;

/** The lines of a run file, without torn ones and without those of a window that had lost the run. */
export function readRun(text: string, run: string): KeptRun | undefined {
  let flow: FlowFile | undefined;
  const lines: Line[] = [];
  let n = 0;
  for (const raw of text.split('\n')) {
    let v: { n?: unknown; flow?: unknown; t?: unknown };
    try {
      v = JSON.parse(raw) as typeof v;
    } catch {
      continue;
    }
    if (!v || typeof v !== 'object' || typeof v.n !== 'number' || v.n < n) continue;
    n = v.n;
    const { n: _n, ...line } = v;
    if (v.t === 'flow') flow ??= v.flow as FlowFile;
    else if (typeof v.t === 'string') lines.push(line as unknown as Line);
  }
  return flow?.steps && lines[0]?.t === 'start' ? { run, flow, lines } : undefined;
}

export class RunStore {
  private serial = 0;
  constructor(
    private readonly storagePath: string,
    /** This window, different from every other one. */
    private readonly owner: string,
    private readonly now: () => number = Date.now,
  ) {}

  private get dir(): string {
    return path.join(this.storagePath, 'flows', 'runs');
  }
  private file(run: string, ext: 'jsonl' | 'owner' | 'lock'): string {
    if (!RUN.test(run)) throw new Error(`not the name of a run: ${run}`);
    return path.join(this.dir, `${run}.${ext}`);
  }

  private async read(run: string): Promise<KeptRun | undefined> {
    const text = await fs.readFile(this.file(run, 'jsonl'), 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? '' : Promise.reject(e)));
    return readRun(text, run);
  }

  private async ownerOf(run: string): Promise<Owner | undefined> {
    const text = await fs.readFile(this.file(run, 'owner'), 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : Promise.reject(e)));
    if (text === undefined) return undefined;
    try {
      const o = JSON.parse(text) as Owner;
      if (typeof o.by === 'string' && Number.isInteger(o.n) && Number.isFinite(o.at)) return o;
    } catch {
      // damaged: the number of its lines still counts
    }
    return undefined;
  }

  private async setOwner(run: string, o: Owner): Promise<void> {
    const tmp = `${this.file(run, 'owner')}.tmp`; // written under the run's lock: one writer
    await fs.writeFile(tmp, JSON.stringify(o), 'utf8');
    await retry(() => fs.rename(tmp, this.file(run, 'owner')));
  }

  private async append(run: string, text: string): Promise<void> {
    const h = await fs.open(this.file(run, 'jsonl'), 'a+');
    try {
      const { size } = await h.stat();
      const last = Buffer.alloc(1);
      if (size) await h.read(last, 0, 1, size - 1);
      await h.appendFile(size && last[0] !== 10 ? `\n${text}` : text, 'utf8');
      await h.sync();
    } finally {
      await h.close();
    }
  }

  /** Every run there is but those in `but`, the newest first. A file that cannot be read is left out, never guessed at. */
  async all(but: ReadonlySet<string> = new Set()): Promise<KeptRun[]> {
    const names = (await fs.readdir(this.dir).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? [] : Promise.reject(e)))).filter((f) => f.endsWith('.jsonl') && !but.has(f.slice(0, -6)));
    const out: KeptRun[] = [];
    for (const f of names) {
      const r = await this.read(f.slice(0, -6)).catch(() => undefined);
      if (r) out.push(r);
    }
    return out.sort((a, b) => startOf(b).at - startOf(a).at);
  }

  /**
   * Keeps a new run. It is refused only when the last one about the same thing is still at work: a flow that is full takes it later (`turn`), so nothing that happens
   * is lost to a limit. Looking and keeping are one closed step for all windows, so two events at the same moment cannot both be the first.
   * `replace`: gets the runs the new one takes the place of; they are stopped before this one exists.
   */
  async begin(flow: FlowFile, start: Omit<StartLine, 't' | 'run' | 'flow' | 'at'>, replace: (old: KeptRun) => Promise<void>): Promise<Begun> {
    return withLock(path.join(this.dir, 'begin.lock'), async () => {
      const at = this.now();
      const runs = await this.all();
      const mine = runs.filter((r) => r.flow.id === flow.id);
      const same = mine.filter((r) => !isOver(r) && startOf(r).subject === start.subject);
      if (same.length && flow.limits.again === 'skip') return { not: 'It is still at work on the last one.' };
      if (start.why !== 'hand' && mine.filter(inLine).length >= IN_LINE) return { not: `${IN_LINE} wait for their turn already. Something starts it again and again.` };
      for (const r of same) await replace(r);
      const run = `${flow.id}-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const line: StartLine = { t: 'start', at, run, flow: flow.id, ...start };
      await this.append(run, `${JSON.stringify({ n: 0, t: 'flow', flow })}\n${JSON.stringify({ n: 0, ...(masked(line) as object) })}\n`);
      await this.tidy(runs, at);
      return { run };
    });
  }

  /** Why this flow has no room for one more now. `works`: is there something in that run that is not a person's to do? One that only waits for an answer takes no place. */
  full(flow: FlowFile, runs: readonly KeptRun[], works: (r: KeptRun) => boolean): string | undefined {
    const mine = runs.filter((r) => r.flow.id === flow.id);
    const at = this.now();
    if (mine.filter((r) => at - (turnOf(r) ?? -Infinity) < HOUR).length >= flow.limits.runsPerHour) return `It started ${flow.limits.runsPerHour} times in the last hour. This one waits for its turn.`;
    const most = flow.limits.atOnce ?? AT_ONCE;
    return mine.filter((r) => turnOf(r) !== undefined && !isOver(r) && works(r)).length >= most ? `It is at work on ${most} already. This one waits for its turn.` : undefined;
  }

  /** Lets a run out of the line, unless its flow is full: then the reason. One closed step for all windows. A person who presses Run never waits for a limit. */
  async turn(h: Held, works: (r: KeptRun) => boolean): Promise<string | undefined> {
    if (!inLine(h)) return undefined;
    return withLock(path.join(this.dir, 'begin.lock'), async () => {
      const no = startOf(h).why === 'hand' ? undefined : this.full(h.flow, await this.all(), works);
      if (!no) h.lines.push(await h.write({ t: 'turn', at: this.now() }));
      return no;
    });
  }

  private async tidy(runs: readonly KeptRun[], at: number): Promise<void> {
    const over = runs.filter(isOver);
    for (const [i, r] of over.entries()) {
      if (i < KEPT && at - startOf(r).at < KEPT_MS) continue;
      for (const ext of ['jsonl', 'owner'] as const) await fs.rm(this.file(r.run, ext), { force: true }).catch(() => undefined);
    }
  }

  /** Takes a run nobody carries. `undefined`: another window has it, or it is not there. */
  async take(run: string): Promise<Held | undefined> {
    const by = `${this.owner}#${++this.serial}`;
    const lock = this.file(run, 'lock');
    const got = await withLock(lock, async () => {
      const had = await this.ownerOf(run);
      if (had?.by && Math.abs(this.now() - had.at) < LEASE_FRESH_MS) return undefined;
      const text = await fs.readFile(this.file(run, 'jsonl'), 'utf8').catch(() => '');
      const kept = readRun(text, run);
      if (!kept) return undefined;
      const n = Math.max(had?.n ?? 0, ...[...text.matchAll(/^\{"n":(\d+)/gm)].map((m) => Number(m[1]))) + 1;
      await this.setOwner(run, { by, n, at: this.now() });
      return { kept, n };
    });
    if (!got) return undefined;
    const { kept, n } = got;
    /** Does `work` only while this is still the one that carries the run. */
    const mine = <T>(work: () => Promise<T>): Promise<T | undefined> => withLock(lock, async () => ((await this.ownerOf(run))?.by === by ? work() : undefined));
    return {
      ...kept,
      write: async (line) => {
        const keep = masked(line) as Line;
        const ok = await mine(async () => {
          await this.append(run, `${JSON.stringify({ n, ...keep })}\n`);
          await this.setOwner(run, { by, n, at: this.now() });
          return true;
        });
        if (!ok) throw new Lost();
        return keep;
      },
      beat: async () => !!(await mine(async () => (await this.setOwner(run, { by, n, at: this.now() }), true))),
      free: async () => void (await mine(() => this.setOwner(run, { by: '', n, at: this.now() }))),
    };
  }
}
