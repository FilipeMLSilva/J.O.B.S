// Dev and PO are independent. State that belongs to one mode (its queue, its autonomy switches, its notification bookkeeping) lives
// in one slot per mode and is never read through the other mode's slot. `vscode`-free.

import type { ExecMode } from '../wizard/types.js';

export const MODES: readonly ExecMode[] = ['dev', 'po'];

/** One value per mode, made on first use. `for(mode)` is the only way in, so a Dev read cannot see PO state. */
export class ModeScoped<T> {
  private readonly slots = new Map<ExecMode, T>();

  constructor(private readonly make: () => T) {}

  for(mode: ExecMode): T {
    let v = this.slots.get(mode);
    if (v === undefined) {
      v = this.make();
      this.slots.set(mode, v);
    }
    return v;
  }

  /** Both slots, Dev first (for a quiet count on the inactive segment). */
  all(): Record<ExecMode, T> {
    return { dev: this.for('dev'), po: this.for('po') };
  }
}

/** The other mode: where the quiet count is drawn. */
export const otherMode = (m: ExecMode): ExecMode => (m === 'dev' ? 'po' : 'dev');
