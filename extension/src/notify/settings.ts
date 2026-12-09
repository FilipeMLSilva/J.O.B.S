// `jobs.notify.*` read from any configuration getter, so the editor and a test share one reader. `vscode`-free.

import { DEFAULT_NOTIFY_SETTINGS, NOTIFY_TYPES, type NotifySettings, type NotifyType } from './types.js';

export type ConfigGet = (key: string) => unknown;

function num(v: unknown, fallback: number, min: number, max: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

/** `get` takes the key without the `jobs.` prefix (`notify.toasts`). */
export function readNotifySettings(get: ConfigGet): NotifySettings {
  const d = DEFAULT_NOTIFY_SETTINGS;
  const types: Partial<Record<NotifyType, boolean>> = {};
  for (const t of NOTIFY_TYPES) {
    if (get(`notify.types.${t}`) === false) types[t] = false;
  }
  // `notify.toasts` was the 2.1 master switch; a person who turned it off still gets no Needs you toast.
  return {
    toastNeedsYou: get('notify.toastNeedsYou') !== false && get('notify.toasts') !== false,
    updatesTrayOnly: get('notify.updatesTrayOnly') !== false,
    autonomousHistoryOnly: get('notify.autonomousHistoryOnly') !== false,
    holdWhileFocused: get('notify.holdWhileFocused') !== false,
    chime: get('inbox.sound') !== false,
    chimeWhileFocused: get('notify.chimeWhileFocused') === true,
    types,
    coalesceSeconds: num(get('notify.coalesceSeconds'), d.coalesceSeconds, 0, 600),
    historyMax: num(get('notify.historyMax'), d.historyMax, 10, 500),
    historyDays: num(get('notify.historyDays'), d.historyDays, 1, 30),
  };
}
