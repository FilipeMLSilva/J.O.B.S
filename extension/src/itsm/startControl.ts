// The ONE button of an ITSM item without a Jira counterpart, in the shipped Start control's place (cockpit/startControl.ts):
//   Click 1  "Assign to me": a verified ServiceNow write (the click is the consent; a toast with Undo follows, as for Jira).
//   Click 2  "Triage": assigns first when it is still needed, gathers the ticket's context BY CODE, opens the chat "ITSM - <number>" with it and records
//            "Triage started" in Activity. The routing card after triage is B4's; B2b stops at the chat and the Activity line.
// The phases are the shipped StartPhase words (assign, assigning, start, starting, started), so the page's button, its mark and its double-click rule are
// the shipped ones; only the labels differ (`itsmStartView`). A fast double-click cannot run a step twice: `busy` is set before anything is awaited.
// With a Jira counterpart the shipped Start control runs instead (Start = the normal pipeline in `Dev - <JIRA-KEY>`), keyed by the Jira key.
// Pure of the editor: ServiceNow (through ItsmActions), the context, the chat, the toast and the clock are ports. Free of `vscode`.

import type { StartPhase, StartView } from '../cockpit/startControl.js';
import { startViewOf } from '../cockpit/startControl.js';
import type { ItsmOutcome, ItsmTarget } from './actions.js';
import { stateKind } from './model.js';
import type { ItsmRecord } from './types.js';

/** The shipped labels with ITSM's words: the second click is Triage, not Start. */
const LABELS: Partial<Record<StartPhase, string>> = { start: 'Triage', starting: 'Triaging…', started: 'Triaged' };

export function itsmStartView(phase: StartPhase, note?: string): StartView {
  const v = startViewOf(phase, note);
  const label = LABELS[phase];
  return label ? { ...v, label } : v;
}

export type ItsmStartPhase = Extract<StartPhase, 'none' | 'assign' | 'assigning' | 'start' | 'starting' | 'started'>;

/** The phase an ITSM ticket opens in. Finished ones get no button; someone else's has none either (a reassignment is the Assign to me action under the tabs). */
export function itsmInitialPhase(rec: Pick<ItsmRecord, 'assignee' | 'assignedToMe' | 'state'>, triaged: boolean): ItsmStartPhase {
  const kind = stateKind(rec.state.label || rec.state.value);
  if (kind === 'closed' || kind === 'resolved') return 'none';
  if (!rec.assignee) return 'assign';
  if (!rec.assignedToMe) return 'none';
  return triaged ? 'started' : 'start';
}

export interface ItsmStartPorts {
  assign(t: ItsmTarget): Promise<ItsmOutcome>;
  unassign(t: ItsmTarget): Promise<ItsmOutcome>;
  /** Reads the ticket and opens "ITSM - <number>" with its context in the first message. Resolves once the chat is open. */
  triage(t: ItsmTarget): Promise<{ ok: boolean; message?: string }>;
  /** Records that triage started (the link store's `triaged`, and an Activity line "Triage started"). */
  recordTriage(t: ItsmTarget): void;
  toast(text: string, undo?: { label: string; run: () => void }): void;
  trace(line: string): void;
  /** The control changed; the cockpit redraws. */
  changed?(number: string): void;
}

export type ItsmClickOutcome = { status: 'assigned' } | { status: 'triaged' } | { status: 'ignored'; reason: string } | { status: 'error'; message: string };

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class ItsmStartControl {
  private readonly phases = new Map<string, StartPhase>();
  private readonly notes = new Map<string, string>();

  constructor(private readonly p: ItsmStartPorts) {}

  view(rec: Pick<ItsmRecord, 'number' | 'assignee' | 'assignedToMe' | 'state'>, triaged: boolean): StartView {
    const base = itsmInitialPhase(rec, triaged);
    const seen = this.phases.get(rec.number);
    if (seen === 'assigning' || seen === 'starting') return itsmStartView(seen, this.notes.get(rec.number));
    // A click in flight, or a step finished in this window, wins over a read that has not refreshed yet; a ticket that is over or someone else's does not.
    const phase: StartPhase = base === 'none' || base === 'started' ? base : (seen ?? base);
    return itsmStartView(phase, this.notes.get(rec.number));
  }

  private set(n: string, phase: StartPhase, note?: string): void {
    this.phases.set(n, phase);
    if (note) this.notes.set(n, note);
    else this.notes.delete(n);
    this.p.changed?.(n);
  }

  isBusy(n: string): boolean {
    const s = this.phases.get(n);
    return s === 'assigning' || s === 'starting';
  }

  /** The click. `from` is the phase the button showed when it was pressed; a click on a phase that has moved on is ignored. */
  async click(t: ItsmTarget, from: StartPhase): Promise<ItsmClickOutcome> {
    const n = t.number;
    if (this.isBusy(n)) return { status: 'ignored', reason: 'a step is already running' };
    const now = this.phases.get(n);
    if (now !== undefined && now !== from) return { status: 'ignored', reason: `the button moved on from "${from}" to "${now}"` };
    if (from === 'assign') return this.assignStep(t);
    if (from === 'start') return this.triage(t, false);
    return { status: 'ignored', reason: `nothing to do from "${from}"` };
  }

  private async assignStep(t: ItsmTarget): Promise<ItsmClickOutcome> {
    const n = t.number;
    this.set(n, 'assigning'); // before anything is awaited: a double-click lands on the disabled state
    const out = await this.p.assign(t).catch((e: unknown) => ({ ok: false as const, message: msg(e) }));
    if (!out.ok) {
      this.set(n, 'assign', `Failed: ${out.message}`);
      this.p.trace(`[jobs-itsm] ${n}: assign failed - ${out.message}`);
      return { status: 'error', message: out.message };
    }
    this.set(n, 'start');
    this.p.toast(`${n} is yours.`, { label: 'Undo', run: () => void this.undo(t) });
    return { status: 'assigned' };
  }

  /** Triage: assigns first when the ticket is still nobody's (`needAssign`), then reads it and opens the chat. */
  async triage(t: ItsmTarget, needAssign: boolean): Promise<ItsmClickOutcome> {
    const n = t.number;
    this.set(n, 'starting');
    try {
      if (needAssign) {
        const a = await this.p.assign(t);
        if (!a.ok) {
          this.set(n, 'assign', `Failed: ${a.message}`);
          return { status: 'error', message: a.message };
        }
      }
      const opened = await this.p.triage(t);
      if (!opened.ok) {
        this.set(n, 'start', opened.message ?? 'The chat could not be opened.');
        return { status: 'error', message: opened.message ?? 'The chat could not be opened.' };
      }
      this.p.recordTriage(t);
      this.p.trace(`[jobs-itsm] ${n}: triage started`);
      this.set(n, 'started');
      return { status: 'triaged' };
    } catch (err) {
      this.set(n, needAssign ? 'assign' : 'start', `Failed: ${msg(err)}`);
      return { status: 'error', message: msg(err) };
    }
  }

  /** Undo of click 1: clears the assignee again (a verified write). */
  async undo(t: ItsmTarget): Promise<void> {
    const n = t.number;
    if (this.isBusy(n)) return;
    this.set(n, 'assigning');
    const out = await this.p.unassign(t).catch((e: unknown) => ({ ok: false as const, message: msg(e) }));
    if (out.ok) {
      this.phases.delete(n);
      this.notes.delete(n);
      this.p.changed?.(n);
      this.p.toast(`${n} is unassigned again.`);
    } else {
      this.set(n, 'start', `Undo failed: ${out.message}`);
      this.p.toast(`Could not undo ${n}: ${out.message}`);
    }
  }

  /** The button forgets what it knew (the ticket left, or was reset). */
  forget(n: string): void {
    this.phases.delete(n);
    this.notes.delete(n);
    this.p.changed?.(n);
  }
}
