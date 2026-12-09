// The per-chat sessions of this window, without the editor: one session per item chat key, made on first use, and the
// one that last took a turn (what the status bar, Home and the cockpit's top bar describe). `register.ts` wires the real sessions in.
// `vscode`-free so the "readout follows the active chat" rule is testable.

import type { ContextReadout } from './indicator.js';
import type { MasterSession } from './session.js';

/** The snapshot the status bar and Home show (wording is in indicator.ts). */
export function contextReadout(s: MasterSession): ContextReadout {
  const r = s.readout();
  return {
    contextTokens: r.contextTokens,
    capTokens: r.capTokens,
    pct: r.pct,
    creditsAvailable: r.credits !== undefined,
    creditsToday: r.credits?.usedToday,
    creditsCapDay: r.credits?.capDay,
    inFlight: r.inFlight,
  };
}

export class ItemSessions<S> {
  private readonly items = new Map<string, S>();
  private last: S | undefined;
  private make: ((key: string) => S) | undefined;

  constructor(private readonly onActive?: (s: S) => void) {}

  /** Until a factory is set (the window is not registered yet) there are no item sessions. */
  setFactory(make: ((key: string) => S) | undefined): void {
    this.make = make;
  }

  /** The session of one chat; taking it makes it the active one. */
  get(key: string): S | undefined {
    if (!this.make) return undefined;
    let s = this.items.get(key);
    if (!s) {
      s = this.make(key);
      this.items.set(key, s);
    }
    if (this.last !== s) {
      this.last = s;
      this.onActive?.(s);
    }
    return s;
  }

  /** The chat that last took a turn, else the base session: what a readout describes. */
  active(base: S | undefined): S | undefined {
    return this.last ?? base;
  }
}
