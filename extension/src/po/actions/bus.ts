// The PO event bus. The chat echo ("You kept G. Hopper's change in the panel") and the live "Filled from chat" tag travel on it; S1's
// PO surface subscribes. `vscode`-free.

import type { PoEvent, PoEventPort } from './types.js';

export class PoEventBus implements PoEventPort {
  private readonly listeners = new Set<(e: PoEvent) => void>();
  /** The last events, newest last, so a surface that opens late can show what it missed. */
  private recent: PoEvent[] = [];

  emit(event: PoEvent): void {
    this.recent = [...this.recent, event].slice(-50);
    for (const l of [...this.listeners]) {
      try {
        l(event);
      } catch {
        // a listener never breaks the action that raised the event
      }
    }
  }

  subscribe(listener: (e: PoEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  history(): readonly PoEvent[] {
    return this.recent;
  }
}

let shared: PoEventBus | undefined;
/** The one bus of this window. */
export function poEvents(): PoEventBus {
  shared ??= new PoEventBus();
  return shared;
}
