// The roster map is a file, not a setting, so a write from outside the Agents screen (the configurator's `jobs_agentsAssign` in chat)
// fires no configuration event. The writer calls `agentsMapChanged()`; an open Agents screen (agentsPanel.ts) listens and redraws its agents section.
// A leaf module (no imports), so the chat side and the screen side never import each other.

const listeners = new Set<() => void>();

/** Subscribe; returns the unsubscribe. */
export function onAgentsMapChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

// A sibling signal: a `jobs_checkAgent` run (or a baseline refresh) stored new check results, so an open Agents screen reads them again and redraws its amber lines.
const checkListeners = new Set<() => void>();

/** Subscribe to "the agent check results changed"; returns the unsubscribe. */
export function onAgentChecksChanged(fn: () => void): () => void {
  checkListeners.add(fn);
  return () => {
    checkListeners.delete(fn);
  };
}

/** Tell an open Agents screen that agent check results were stored. Never throws. */
export function agentChecksChanged(): void {
  for (const fn of [...checkListeners]) {
    try {
      fn();
    } catch {
      // a redraw failing must not fail the check that triggered it
    }
  }
}

/** Tell an open Agents screen that the roster map changed. Never throws. */
export function agentsMapChanged(): void {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      // a redraw failing must not fail the write that triggered it
    }
  }
}
