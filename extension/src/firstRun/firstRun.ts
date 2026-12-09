// First-run logic, free of `vscode` so it is unit-tested with a fake state
// store. Two facts live in `globalState`: whether the setup wizard has been
// auto-opened, and whether setup has completed. The wizard opens by itself at
// most once, and never once setup has completed.

export const WIZARD_AUTO_OPENED_KEY = 'jobs.firstRun.wizardAutoOpened';
export const SETUP_COMPLETED_KEY = 'jobs.firstRun.setupCompleted';

/** The slice of `vscode.Memento` this needs. */
export interface StateStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

export function isSetupCompleted(state: StateStore): boolean {
  return state.get<boolean>(SETUP_COMPLETED_KEY) === true;
}

/** Records that the wizard's Verify step passed. */
export async function markSetupCompleted(state: StateStore): Promise<void> {
  await state.update(SETUP_COMPLETED_KEY, true);
}

/**
 * Opens the wizard if setup has never completed and it has not already been
 * opened automatically. The flag is written before the wizard opens, so a
 * crash while opening cannot make it reappear on every start. Returns whether
 * it opened.
 */
export async function openWizardOnFirstRun(state: StateStore, openWizard: () => void): Promise<boolean> {
  if (isSetupCompleted(state) || state.get<boolean>(WIZARD_AUTO_OPENED_KEY) === true) {
    return false;
  }
  await state.update(WIZARD_AUTO_OPENED_KEY, true);
  openWizard();
  return true;
}

export interface SpawnFailure {
  /** Node error code (`EACCES`, `ENOENT`, ...) when the spawn itself failed. */
  code?: string;
  message?: string;
  /** Signal that ended a process which started and then died at once. */
  signal?: string;
}

/**
 * True when a failure to start the helper on a Mac looks like Gatekeeper or
 * quarantine (a blocked or killed unsigned program) rather than, say, a
 * missing file. Used only to choose a more useful message; nothing is ever
 * changed on the machine.
 */
export function looksLikeGatekeeperBlock(platform: string, failure: SpawnFailure): boolean {
  if (platform !== 'darwin') return false;
  if (failure.code === 'EACCES' || failure.code === 'EPERM') return true;
  if (failure.signal === 'SIGKILL') return true;
  return /quarantine|developer cannot be verified|cannot be opened|is damaged|operation not permitted|not permitted/i.test(
    failure.message ?? '',
  );
}

export const MAC_STEP_ID = 'mac';
export const GATEKEEPER_MESSAGE =
  'J.O.B.S could not start its helper program. On a Mac this is usually Gatekeeper blocking an unsigned program. ' +
  'Nothing was changed. The "Get started" walkthrough has the Mac steps.';
