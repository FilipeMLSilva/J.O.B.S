// "Signed in until the PC shuts down": a session or a token is kept in SecretStorage together with the machine's BOOT time. A value whose
// stamp is not the current boot's is a leftover from before a restart: it is discarded (and deleted), never used. vscode-free.
//
// The boot time is `now - uptime`. It is not exact (two reads differ by a few ms of clock jitter, and a clock correction moves it), so two
// boot times within BOOT_TOLERANCE_MS are the same boot; a real restart differs by far more than that (a PC cannot reboot in two minutes).

import * as os from 'node:os';

export const BOOT_TOLERANCE_MS = 120_000;

/** The current boot's time, ms since the epoch. */
export function currentBootTime(now: () => number = Date.now, uptimeSeconds: () => number = os.uptime): number {
  return Math.round(now() - uptimeSeconds() * 1000);
}

export const sameBoot = (a: number, b: number): boolean => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= BOOT_TOLERANCE_MS;

/** The secret as stored: the value and the boot it was made in. */
export function stampValue(value: unknown, boot: number): string {
  return JSON.stringify({ boot, value });
}

/** The value of a stored secret, or undefined when it is empty, unreadable, unstamped or from another boot (`stale`). */
export function readStamped<T>(raw: string | undefined, boot: number): { value?: T; stale: boolean } {
  if (!raw) return { stale: false };
  try {
    const p = JSON.parse(raw) as { boot?: unknown; value?: unknown };
    if (typeof p.boot !== 'number' || p.value === undefined || p.value === null || !sameBoot(p.boot, boot)) return { stale: true };
    return { value: p.value as T, stale: false };
  } catch {
    return { stale: true };
  }
}
