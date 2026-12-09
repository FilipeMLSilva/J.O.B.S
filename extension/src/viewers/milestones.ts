// Progress of one viewer action as milestones: the same idea as the Dev pipeline's plan milestones (fixed steps, each
// pending, running, done, skipped or failed), so a PR review and a ticket start read like a pipeline run. Pure.

import type { Milestone, ViewerAction } from './types.js';

/** The fixed steps of each action, in order. A step that does not apply is `skipped`, never removed. */
export const ACTION_STEPS: Readonly<Record<ViewerAction, readonly { id: string; label: string }[]>> = {
  status: [
    { id: 'fetched', label: 'Fetched' },
    { id: 'checked', label: 'Checks and reviews read' },
  ],
  review: [
    { id: 'fetched', label: 'Fetched' },
    { id: 'diff_read', label: 'Diff read' },
    { id: 'drafted', label: 'Drafted' },
    { id: 'awaiting_approval', label: 'Waiting for your approval' },
    { id: 'posted', label: 'Posted' },
  ],
  recheck: [
    { id: 'fetched', label: 'Fetched' },
    { id: 'diff_read', label: 'New commits read' },
    { id: 'drafted', label: 'Verdict per comment drafted' },
    { id: 'awaiting_approval', label: 'Waiting for your approval' },
    { id: 'posted', label: 'Posted' },
  ],
  'assign-start': [
    { id: 'transitions', label: 'Transitions detected' },
    { id: 'awaiting_approval', label: 'Waiting for your approval' },
    { id: 'assigned', label: 'Assigned to you' },
    { id: 'started', label: 'Moved to In Progress' },
  ],
  'start-dev': [
    { id: 'setup', label: 'Setup' },
    { id: 'writer', label: 'Code written' },
    { id: 'checks', label: 'Checks' },
    { id: 'validate', label: 'Validated' },
    { id: 'publish', label: 'Pushed and PR opened' },
  ],
  refine: [
    { id: 'fetched', label: 'Ticket read' },
    { id: 'refined', label: 'Refined (read-only)' },
  ],
  promote: [
    { id: 'candidates', label: 'Candidates found' },
    { id: 'awaiting_approval', label: 'Waiting for your approval' },
    { id: 'linked', label: 'Ticket linked' },
    { id: 'rekeyed', label: 'Branch and PR re-keyed' },
  ],
};

export class MilestoneTrack {
  private readonly list: Milestone[];

  constructor(
    readonly action: ViewerAction,
    private readonly onChange: (action: ViewerAction, milestones: readonly Milestone[]) => void = () => {},
    steps: readonly { id: string; label: string }[] = ACTION_STEPS[action],
  ) {
    this.list = steps.map((s) => ({ id: s.id, label: s.label, state: 'pending' as const }));
  }

  get milestones(): readonly Milestone[] {
    return this.list.map((m) => ({ ...m }));
  }

  private set(id: string, state: Milestone['state'], note?: string): void {
    const m = this.list.find((x) => x.id === id);
    if (!m) return;
    m.state = state;
    if (note !== undefined) m.note = note;
    this.onChange(this.action, this.milestones);
  }

  running(id: string, note?: string): void {
    this.set(id, 'running', note);
  }
  done(id: string, note?: string): void {
    this.set(id, 'done', note);
  }
  skipped(id: string, note?: string): void {
    this.set(id, 'skipped', note);
  }
  /** Marks `id` failed and every later step skipped. */
  failed(id: string, note: string): void {
    const at = this.list.findIndex((x) => x.id === id);
    this.set(id, 'failed', note);
    for (const m of this.list.slice(at + 1)) if (m.state === 'pending') m.state = 'skipped';
    this.onChange(this.action, this.milestones);
  }

  /** `done` ids, for a one-line trace. */
  summary(): string {
    return this.list.map((m) => `${m.id}:${m.state}`).join(' ');
  }
}
