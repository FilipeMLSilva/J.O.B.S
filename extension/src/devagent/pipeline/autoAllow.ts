// The opt-in `jobs.dev.allowPushAndPrWithoutAsking`: what happens when it is switched on in the editor. Turning it on
// shows a modal warning (publish.ts: AUTO_ALLOW_WARNING) and the choice is kept only if the person confirms; a
// decline puts the setting back to false. The confirmation is remembered (`acked`), and the pipeline honours the
// setting only while it is remembered, so a value edited into settings.json by hand still has to be confirmed before it
// does anything. Turning the setting off forgets the confirmation. Pure over its ports; no `vscode` import.

/** Where the confirmation is remembered (global state). */
export const AUTO_ALLOW_ACK_KEY = 'jobs.dev.autoAllowAccepted';

export interface AutoAllowPorts {
  /** Has the person confirmed the warning for the setting's current "on" period? */
  acked(): boolean;
  setAcked(value: boolean): Promise<void> | PromiseLike<void>;
  /** The modal warning; true only when the person confirms. */
  confirm(): Promise<boolean>;
  /** Writes `false` back to the setting. */
  revert(): Promise<void> | PromiseLike<void>;
}

export type AutoAllowChange = 'cleared' | 'unchanged' | 'confirmed' | 'reverted';

/** Called when the setting changes and once at start-up, with the setting's current value. */
export async function onAutoAllowChanged(setting: boolean, ports: AutoAllowPorts): Promise<AutoAllowChange> {
  if (!setting) {
    if (ports.acked()) await ports.setAcked(false);
    return 'cleared';
  }
  if (ports.acked()) return 'unchanged';
  if (await ports.confirm()) {
    await ports.setAcked(true);
    return 'confirmed';
  }
  await ports.revert();
  return 'reverted';
}

/** What the pipeline reads: on only when the setting is on AND the warning was confirmed. */
export function effectiveAutoAllow(setting: boolean, acked: boolean): boolean {
  return setting && acked;
}

export interface ToggleOnPorts {
  /** The modal warning; true only on "I am accountable". */
  confirm(): Promise<boolean>;
  /** Records the acknowledgement for this "on" period. */
  setAcked(value: boolean): Promise<void> | PromiseLike<void>;
  /** Writes the setting itself. */
  saveSetting(on: boolean): Promise<void> | PromiseLike<void>;
}

/**
 * The command path for switching an accountable setting ON (P1, 2026-10-16): ask FIRST, save AFTER. Cancel writes nothing: the setting
 * is never `true` while the warning is open, a reload or crash during the warning leaves nothing behind, and Settings Sync has
 * nothing to carry. On "I am accountable" the acknowledgement is written first and the setting second, so the config watcher
 * (`onAutoAllowChanged`) sees an acknowledged setting and does not ask a second time. Ticking the box directly in Settings is a
 * different path (VS Code saves the box itself, then `onAutoAllowChanged` asks and reverts on Cancel).
 */
export async function turnOnConfirmedFirst(ports: ToggleOnPorts): Promise<'confirmed' | 'cancelled'> {
  if (!(await ports.confirm())) return 'cancelled';
  await ports.setAcked(true);
  await ports.saveSetting(true);
  return 'confirmed';
}
