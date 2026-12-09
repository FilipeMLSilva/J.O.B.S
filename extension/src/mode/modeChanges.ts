//

import type { ExecMode } from '../wizard/types.js';

export type ModeListener = (mode: ExecMode) => void;

export class ModeChanges {
  private readonly listeners = new Set<ModeListener>();

  on(listener: ModeListener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  /** Tells every listener the mode that is now active. One listener's failure never stops the others. */
  emit(mode: ExecMode): void {
    for (const l of [...this.listeners]) {
      try {
        l(mode);
      } catch {
        // a loop that cannot restart must not keep the others from switching
      }
    }
  }
}

export const modeChanges = new ModeChanges();

/** Dev is the default: an unknown mode (the engine is not up yet) counts as Dev. */
export const isDevMode = (mode: ExecMode | undefined): boolean => mode !== 'po';
export const isPoMode = (mode: ExecMode | undefined): boolean => mode === 'po';
