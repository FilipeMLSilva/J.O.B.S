//

import type { JiraTransition } from '../jira/types.js';

export type StartPhase = 'none' | 'assign' | 'assigning' | 'start' | 'starting' | 'takeover' | 'taking-over' | 'continue' | 'continuing' | 'started';

export interface StartView {
  phase: StartPhase;
  label: string;
  disabled: boolean;
  /** How many of the 2 segments are filled: 0 before the first click finished, 1 after assigning, 2 once started. */
  steps: 0 | 1 | 2;
  /** The words under the button, when there are any. */
  note?: string;
  /** The mechanical cost estimate for this action (Start, Triage...), coloured by its share of the budget left. It warns and never blocks. */
  estimate?: EstimateLine;
}

/** The note line of an action that costs something: "Estimate $x · y% of the $z left", or "No estimate yet: n of 5 past <kind> recorded" (grey). */
export interface EstimateLine {
  text: string;
  tone: 'green' | 'yellow' | 'red' | 'grey';
  title: string;
}

const VIEW: Record<StartPhase, Omit<StartView, 'phase'>> = {
  none: { label: '', disabled: true, steps: 0 },
  assign: { label: 'Assign to me', disabled: false, steps: 0 },
  assigning: { label: 'Assigning…', disabled: true, steps: 0 },
  start: { label: 'Start', disabled: false, steps: 1 },
  starting: { label: 'Starting…', disabled: true, steps: 1 },
  takeover: { label: 'Takeover', disabled: false, steps: 0 },
  'taking-over': { label: 'Taking over…', disabled: true, steps: 0 },
  continue: { label: 'Continue', disabled: false, steps: 1 },
  continuing: { label: 'Continuing…', disabled: true, steps: 1 },
  started: { label: 'Started', disabled: true, steps: 2 },
};

export function startViewOf(phase: StartPhase, note?: string): StartView {
  return { phase, ...VIEW[phase], ...(note ? { note } : {}) };
}

const DONE = /^(done|closed|resolved|complete|completed|released|won't do|cancell?ed)$/i;

/** The phase a ticket opens in. Finished ones get no button; someone else's is taken over (2026-10-22); one the person took over continues. */
export function initialPhase(t: { assignee: string | null; status: string }, me: string | undefined, development: boolean, takenOver = false): StartPhase {
  if (DONE.test(t.status.trim())) return 'none';
  if (t.assignee === null || t.assignee === '') return 'assign';
  const mine = !!me && t.assignee.toLowerCase() === me.toLowerCase();
  if (!mine) return me ? 'takeover' : 'none';
  if (development) return 'started';
  return takenOver ? 'continue' : 'start';
}

export interface JiraStartPort {
  assign(key: string, user: string, write: { runId: string }): Promise<void>;
  /** Clears the assignee (the Undo). */
  unassign(key: string, write: { runId: string }): Promise<void>;
  issueStatus(key: string): Promise<string>;
  transitions(key: string): Promise<JiraTransition[]>;
  transition(key: string, to: { id: string }, write: { runId: string }): Promise<unknown>;
  /** the Jira user the ticket is assigned to now (null: nobody), read before a takeover so Undo can give it back. */
  assigneeOf?(key: string): Promise<string | null>;
}

/** the tickets taken over and not continued yet (cockpit/takeover.ts). */
export interface TakeoverPort {
  mark(key: string, from: string | null, repos?: readonly string[], branch?: string): void;
  pending(key: string): unknown;
  done(key: string): void;
}

export interface LifecycleStartPort {
  start(key: string, runId: string): Promise<{ status: string; message?: string }>;
}

export interface StartPorts {
  jira: JiraStartPort;
  life: LifecycleStartPort;
  /** The Jira user name assignment takes; undefined when not known. */
  me(): Promise<string | undefined>;
  /** Starts the dev agent for the ticket and opens `Dev - KEY` beside the cockpit. Resolves once launched; it does not wait for the pipeline. */
  startDev(key: string): Promise<void>;
  /** A toast with an Undo button. Never modal. */
  toast(text: string, undo?: { label: string; run: () => void }): void;
  trace(line: string): void;
  /** The control changed; the cockpit redraws. */
  changed?(key: string): void;
  takeover?: TakeoverPort;
  now?: () => number;
}

export type ClickOutcome =
  | { status: 'assigned'; transition?: string }
  | { status: 'taken-over'; from: string | null }
  | { status: 'started' }
  | { status: 'ignored'; reason: string }
  | { status: 'error'; message: string };

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class StartControl {
  private readonly phases = new Map<string, StartPhase>();
  private readonly prior = new Map<string, { status: string; assigned: boolean; from?: string | null }>();
  private readonly notes = new Map<string, string>();

  constructor(private readonly p: StartPorts) {}

  /** What the button shows for a ticket. A click in flight, or one finished in this window, wins over a board that has not refreshed yet. */
  view(key: string, t: { assignee: string | null; status: string }, me: string | undefined, development: boolean): StartView {
    const seen = this.phases.get(key);
    const base = initialPhase(t, me, development, this.p.takeover?.pending(key) !== undefined);
    if (seen === 'assigning' || seen === 'starting' || seen === 'taking-over' || seen === 'continuing') return startViewOf(seen, this.notes.get(key));
    const phase = base === 'none' || base === 'started' ? base : (seen ?? base);
    return startViewOf(phase, this.notes.get(key));
  }

  /** The dev run ended: "Started" gives way to "Start" again (the board decides). */
  settle(key: string): void {
    if (this.phases.get(key) === 'started') {
      this.phases.delete(key);
      this.p.changed?.(key);
    }
  }

  private set(key: string, phase: StartPhase, note?: string): void {
    this.phases.set(key, phase);
    if (note) this.notes.set(key, note);
    else this.notes.delete(key);
    this.p.changed?.(key);
  }

  isBusy(key: string): boolean {
    const s = this.phases.get(key);
    return s === 'assigning' || s === 'starting' || s === 'taking-over' || s === 'continuing';
  }

  /** The click. `from` is the phase the button showed when it was pressed; a click on a phase that has moved on is ignored. */
  async click(key: string, from: StartPhase): Promise<ClickOutcome> {
    if (this.isBusy(key)) return { status: 'ignored', reason: 'a step is already running' };
    // A late click from a button that has already moved on (a double-click's second press) must not run the earlier step again.
    const now = this.phases.get(key);
    if (now !== undefined && now !== from) return { status: 'ignored', reason: `the button moved on from "${from}" to "${now}"` };
    if (from === 'assign') return this.assignStep(key);
    if (from === 'start') return this.startStep(key);
    if (from === 'takeover') return this.takeoverStep(key);
    if (from === 'continue') return this.startStep(key, 'continue');
    return { status: 'ignored', reason: `nothing to do from "${from}"` };
  }

  private async assignStep(key: string): Promise<ClickOutcome> {
    this.set(key, 'assigning'); // before anything is awaited: a double-click lands on the disabled state
    const runId = `cockpit-${key.toLowerCase()}-${(this.p.now ?? Date.now)().toString(36)}`;
    let user: string | undefined;
    let before = '';
    let assigned = false;
    try {
      user = await this.p.me();
      if (!user) {
        this.set(key, 'assign', 'J.O.B.S does not know your Jira user yet, so it cannot assign. Nothing was written.');
        return { status: 'error', message: 'J.O.B.S does not know your Jira user yet, so it cannot assign. Nothing was written.' };
      }
      before = await this.p.jira.issueStatus(key).catch(() => '');
      await this.p.jira.assign(key, user, { runId });
      assigned = true;
      const moved = await this.p.life.start(key, runId);
      this.prior.set(key, { status: before, assigned: true });
      this.p.trace(`[jobs-cockpit] ${key}: assigned to ${user}; start -> ${moved.status}`);
      this.set(key, 'start', moved.status === 'error' || moved.status === 'unknown' ? moved.message : undefined);
      this.p.toast(
        moved.status === 'moved' || moved.status === 'already' ? `${key} is yours and in progress.` : `${key} is yours. ${moved.message ?? 'The status was not changed.'}`,
        { label: 'Undo', run: () => void this.undo(key) },
      );
      return { status: 'assigned' };
    } catch (err) {
      this.prior.set(key, { status: before, assigned });
      this.set(key, assigned ? 'start' : 'assign', `Failed: ${msg(err)}`);
      this.p.trace(`[jobs-cockpit] ${key}: assign failed - ${msg(err)}`);
      return { status: 'error', message: msg(err) };
    }
  }

  /**
   * Takeover. The ticket becomes the person's (the previous owner is read first, for the Undo), moves to In Progress when it is
   * not there yet, and is marked taken over: Continue's run checks out the previous owner's branch and pulls it before Research.
   */
  private async takeoverStep(key: string, repos?: readonly string[], branch?: string): Promise<ClickOutcome> {
    this.set(key, 'taking-over');
    const runId = `cockpit-${key.toLowerCase()}-${(this.p.now ?? Date.now)().toString(36)}`;
    let before = '';
    let from: string | null = null;
    let assigned = false;
    try {
      const user = await this.p.me();
      if (!user) {
        this.set(key, 'takeover', 'J.O.B.S does not know your Jira user yet, so it cannot take the ticket over. Nothing was written.');
        return { status: 'error', message: 'J.O.B.S does not know your Jira user yet, so it cannot take the ticket over. Nothing was written.' };
      }
      from = (await this.p.jira.assigneeOf?.(key).catch(() => null)) ?? null;
      before = await this.p.jira.issueStatus(key).catch(() => '');
      await this.p.jira.assign(key, user, { runId });
      assigned = true;
      const moved = await this.p.life.start(key, runId);
      this.p.takeover?.mark(key, from, repos, branch);
      this.prior.set(key, { status: before, assigned: true, from });
      this.p.trace(`[jobs-cockpit] ${key}: taken over from ${from ?? 'nobody'} by ${user}; start -> ${moved.status}`);
      this.set(key, 'continue', moved.status === 'error' || moved.status === 'unknown' ? moved.message : undefined);
      this.p.toast(`${key} is yours now${from ? `, taken over from ${from}` : ''}. Continue checks out its branch and pulls it before Research.`, { label: 'Undo', run: () => void this.undo(key) });
      return { status: 'taken-over', from };
    } catch (err) {
      this.prior.set(key, { status: before, assigned, from });
      if (assigned) this.p.takeover?.mark(key, from, repos, branch);
      this.set(key, assigned ? 'continue' : 'takeover', `Failed: ${msg(err)}`);
      this.p.trace(`[jobs-cockpit] ${key}: takeover failed - ${msg(err)}`);
      return { status: 'error', message: msg(err) };
    }
  }

  /**
   */
  /** `branch`: "Takeover this branch": the run works in that branch's one repository (`repos`), on that branch only. */
  async takeOverWhole(key: string, repos: readonly string[], opts: { branch?: string } = {}): Promise<ClickOutcome> {
    if (this.isBusy(key)) return { status: 'ignored', reason: 'a step is already running' };
    const took = await this.takeoverStep(key, repos, opts.branch);
    if (took.status !== 'taken-over') return took;
    return this.startStep(key, 'continue');
  }

  private async startStep(key: string, idle: 'start' | 'continue' = 'start'): Promise<ClickOutcome> {
    this.set(key, idle === 'continue' ? 'continuing' : 'starting');
    const runId = `cockpit-${key.toLowerCase()}-${(this.p.now ?? Date.now)().toString(36)}`;
    try {
      // Idempotent: a ticket at or past In Progress is not moved again, so this also covers "assigned to me, still To Do".
      const moved = await this.p.life.start(key, runId);
      if (moved.status === 'error') {
        this.set(key, idle, moved.message);
        return { status: 'error', message: moved.message ?? 'The move to In Progress failed.' };
      }
      await this.p.startDev(key);
      this.p.trace(`[jobs-cockpit] ${key}: dev agent started`);
      this.set(key, 'started');
      return { status: 'started' };
    } catch (err) {
      this.set(key, idle, `Failed: ${msg(err)}`);
      return { status: 'error', message: msg(err) };
    }
  }

  /** Revert & Let Go: the button forgets what it knew of the ticket (the board decides again). */
  forget(key: string): void {
    this.phases.delete(key);
    this.prior.delete(key);
    this.notes.delete(key);
    this.p.changed?.(key);
  }

  /** Undo of click 1: unassign (or, after a takeover, give it back to the previous owner), and move back to the status it had when the transition allows it. */
  async undo(key: string): Promise<void> {
    const was = this.prior.get(key);
    if (!was || this.isBusy(key)) return;
    this.set(key, 'assigning');
    const runId = `cockpit-undo-${key.toLowerCase()}-${(this.p.now ?? Date.now)().toString(36)}`;
    let note = '';
    try {
      if (was.status) {
        const options = await this.p.jira.transitions(key);
        const back = options.find((t) => (t.to ?? '').toLowerCase() === was.status.toLowerCase()) ?? options.find((t) => t.name.toLowerCase() === was.status.toLowerCase());
        if (back) await this.p.jira.transition(key, { id: back.id }, { runId });
        else note = ` Jira offers no way back to ${was.status}; move it by hand.`;
      }
      if (was.from) await this.p.jira.assign(key, was.from, { runId });
      else await this.p.jira.unassign(key, { runId });
      this.p.takeover?.done(key);
      this.prior.delete(key);
      this.set(key, was.from ? 'takeover' : 'assign');
      this.p.toast(was.from ? `${key} is back with ${was.from}.${note}` : `${key} is unassigned again.${note}`);
    } catch (err) {
      this.set(key, 'start', `Undo failed: ${msg(err)}`);
      this.p.toast(`Could not undo ${key}: ${msg(err)}`);
    }
  }
}

/** What Jira answers when it is asked too fast (HTTP 429, "too many requests"), in the words a failed step carries. */
const RATE_LIMITED = /\bHTTP 429\b|too many requests|rate.?limit/i;

/**
 * Start (N) starts every ticket at once, and each start first touches Jira (its status, its board, the move to In Progress). Those Jira steps
 * go one at a time, `gapMs` apart, through this queue, and a step Jira refused for its rate limit (nothing was written: a 429 is not applied) is tried
 * again after a growing wait, `retries` times. Only the Jira step waits: the runs themselves go side by side. A step that answers `{ status: 'error' }`
 * with a rate-limit message counts as refused, like one that throws it.
 */
export function jiraTurns(opts: { gapMs?: number; retries?: number; waitMs?: number; sleep?: (ms: number) => Promise<void> } = {}): <T>(task: () => Promise<T>) => Promise<T> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const retries = opts.retries ?? 3;
  const waitMs = opts.waitMs ?? 2_000;
  const limited = (v: unknown): boolean => {
    const o = v as { status?: unknown; message?: unknown } | undefined;
    return !!o && typeof o === 'object' && o.status === 'error' && typeof o.message === 'string' && RATE_LIMITED.test(o.message);
  };
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const once = async (): Promise<T> => {
      for (let n = 0; ; n++) {
        try {
          const out = await task();
          if (n < retries && limited(out)) {
            await sleep(waitMs * 2 ** n);
            continue;
          }
          return out;
        } catch (err) {
          if (n < retries && RATE_LIMITED.test(msg(err))) {
            await sleep(waitMs * 2 ** n);
            continue;
          }
          throw err;
        }
      }
    };
    const run = tail.then(once, once);
    tail = run.then(
      () => sleep(opts.gapMs ?? 250),
      () => sleep(opts.gapMs ?? 250),
    );
    return run;
  };
}
