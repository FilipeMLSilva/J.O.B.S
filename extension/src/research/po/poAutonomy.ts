// PO autonomy. SIX switches, separate from Dev's seven. A switch is the person's standing consent ONLY for its own act, and every autonomous act is logged with its switch.
// Defaults: Sync ON, Research first ON, the rest OFF ("Create when confirmed" is amber, "Off by default"). The shared "Stop all" (Dev's kill switch) stops PO autonomous work too.
// NEVER AUTOMATED, whatever the switches say, enforced here in code: the intent (What, Why); the person's answer to any question; creating an epic, a label or a saga; closing a ticket;
// editing text on a ticket someone else wrote. Pure; no `vscode`.

export const PO_SWITCHES = ['sync', 'researchFirst', 'exactMatches', 'linkDuplicates', 'settle', 'createWhenConfirmed'] as const;
export type PoSwitchId = (typeof PO_SWITCHES)[number];

export const PO_SWITCH_INFO: Readonly<Record<PoSwitchId, { label: string; text: string; default: boolean; amber?: boolean }>> = {
  sync: { label: 'Sync', text: 'Fetches each repository and prepares the fresh copy of main before research, without asking.', default: true },
  researchFirst: { label: 'Research first', text: 'Every question arrives with the agent\'s researched answer shown. You still pick.', default: true },
  exactMatches: { label: 'Exact matches', text: 'Applies an epic or label when exactly one existing one fits. Shown as applied; undo before the write.', default: false },
  linkDuplicates: { label: 'Link duplicates', text: 'Links a probable duplicate as "relates to". It never closes one.', default: false },
  settle: { label: 'Settle', text: 'Clears Needs you items you resolved in Jira directly, after a fresh read.', default: false },
  createWhenConfirmed: { label: 'Create when confirmed', text: 'Writes the ticket once every decision is confirmed and the Definition of Ready has no open blocker, without the last click.', default: false, amber: true },
};

export const NEVER_AUTOMATED = [
  'write-intent',
  'answer-question',
  'create-epic',
  'create-label',
  'create-saga',
  'close-ticket',
  'edit-others-text',
] as const;
export type NeverAutomated = (typeof NEVER_AUTOMATED)[number];

export const NEVER_AUTOMATED_TEXT: Readonly<Record<NeverAutomated, string>> = {
  'write-intent': 'The intent (What and Why)',
  'answer-question': 'Your answer to any question',
  'create-epic': 'Creating an epic',
  'create-label': 'Creating a label',
  'create-saga': 'Creating a saga',
  'close-ticket': 'Closing a ticket',
  'edit-others-text': 'Editing text on a ticket someone else wrote',
};

/** What an autonomous act can be: one per switch, or one of the forbidden ones (so a caller that tries one is refused and the refusal is logged). */
export type PoAutonomousAct = PoSwitchId | NeverAutomated;

const SWITCH_OF: Readonly<Record<PoSwitchId, PoSwitchId>> = { sync: 'sync', researchFirst: 'researchFirst', exactMatches: 'exactMatches', linkDuplicates: 'linkDuplicates', settle: 'settle', createWhenConfirmed: 'createWhenConfirmed' };

export const isNeverAutomated = (act: string): act is NeverAutomated => (NEVER_AUTOMATED as readonly string[]).includes(act);

export interface AutonomyState {
  /** The person's setting for a switch (absent = its default). */
  get(id: PoSwitchId): boolean | undefined;
  /** Dev's kill switch ("Stop all") is on. */
  stopped(): boolean;
}

export const switchOn = (s: AutonomyState, id: PoSwitchId): boolean => !s.stopped() && (s.get(id) ?? PO_SWITCH_INFO[id].default);

/** How many of the six are on, for the top bar ("Autonomous n of 6"). All zero while Stop all is engaged. */
export const autonomousCount = (s: AutonomyState): number => PO_SWITCHES.filter((id) => switchOn(s, id)).length;

export type Permit = { ok: true; switch: PoSwitchId } | { ok: false; why: string };

/** May this act run on its own? The forbidden ones never, whatever the switches say; the others only with their own switch on and no Stop all. */
export function mayAutomate(act: PoAutonomousAct, s: AutonomyState): Permit {
  if (isNeverAutomated(act)) return { ok: false, why: `${NEVER_AUTOMATED_TEXT[act]} is never automated: it is always yours.` };
  if (s.stopped()) return { ok: false, why: 'Stop all is on, so PO autonomous work is stopped too.' };
  const id = SWITCH_OF[act];
  return switchOn(s, id) ? { ok: true, switch: id } : { ok: false, why: `The ${PO_SWITCH_INFO[id].label} switch is off.` };
}

export interface AutonomousLogEntry {
  at: number;
  switch: PoSwitchId;
  key: string;
  what: string;
  /** True when the person can undo it before the write (Exact matches). */
  undoable: boolean;
}

/** Runs an autonomous act only if permitted, and logs it with its switch. A refusal is returned in words and nothing runs. */
export async function runAutonomous<T>(act: PoAutonomousAct, s: AutonomyState, o: { key: string; what: string; undoable?: boolean; now: () => number; log: (e: AutonomousLogEntry) => void }, task: () => Promise<T>): Promise<{ ran: true; result: T } | { ran: false; why: string }> {
  const p = mayAutomate(act, s);
  if (!p.ok) return { ran: false, why: p.why };
  o.log({ at: o.now(), switch: p.switch, key: o.key, what: o.what, undoable: o.undoable === true });
  return { ran: true, result: await task() };
}
