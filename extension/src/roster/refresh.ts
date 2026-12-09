// What fills the roster map in production. `vscode`-free (roster/register.ts is the wiring; a test drives this through its entry).
//
// `RosterEngine.refresh()` scans the repos and writes the map: J.O.B.S Dev where no agent is compatible with the stack, and the B3 migration of a repo
// still mapped to a retired stack default (a yellow-dot fallback, said once). When the old Agents page went (M5a) it lost its only caller, so the map was
// never filled and the migration stopped. Two callers now: the sidecar becoming ready (once, deferred and not awaited by activation), and the Agents screen opening.

import type { RosterEngine } from './engine.js';

export interface RefreshSidecar {
  onStateChanged(listener: (state: string) => void): void;
}

/** The refresh that never throws: a failure (the sidecar is not ready, a repo cannot be read) is one trace line. */
export function safeRefresh(engine: Pick<RosterEngine, 'refresh'>, log: (line: string) => void): () => Promise<void> {
  return async () => {
    try {
      await engine.refresh();
    } catch (err) {
      log(`[jobs-roster] the roster refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

/**
 * Refresh once when the sidecar first reports `ready` (not awaited by anything: activation is never blocked), and return the same refresh for the
 * Agents screen to call when it opens.
 */
export function wireRosterRefresh(sidecar: RefreshSidecar, engine: Pick<RosterEngine, 'refresh'>, log: (line: string) => void): () => Promise<void> {
  const refresh = safeRefresh(engine, log);
  let first = true;
  sidecar.onStateChanged((state) => {
    if (state !== 'ready' || !first) return;
    first = false;
    void refresh();
  });
  return refresh;
}

/**
 * F4 (fall ruling 1): a map change (a pick on the Agents screen, the configurator's write) reaches the blanket mirror. `subscribe` is `onAgentsMapChanged`; the engine
 * reads the map file again (those writers wrote it directly), then the manager is told the integrated list may have changed. Returns the unsubscribe.
 */
export function wireIntegratedSync(
  subscribe: (fn: () => void) => () => void,
  engine: () => Pick<RosterEngine, 'reloadMap'> | undefined,
  manager: () => { integratedChanged(): Promise<void> } | undefined,
  log: (line: string) => void,
): () => void {
  return subscribe(() => {
    try {
      engine()?.reloadMap();
      void manager()?.integratedChanged().catch((err: unknown) => log(`[jobs-roster] the mirror did not sync: ${err instanceof Error ? err.message : String(err)}`));
    } catch (err) {
      log(`[jobs-roster] the mirror did not sync: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}
