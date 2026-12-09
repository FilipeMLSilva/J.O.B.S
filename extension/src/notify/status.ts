// What the rest of J.O.B.S may read about notifications and autonomy without touching either: the unread count and the
// autonomous state. `@jobs /notifications` and `jobs_sessionContext` read it. `register.ts` fills it in; until then it
// says "nothing unread, not autonomous". `vscode`-free, read-only.

export interface NotifyStatus {
  unread: number;
  autonomous: boolean;
  /** The newest unread lines, newest first (a few, for chat). */
  recent: string[];
}

let provider: (() => NotifyStatus) | undefined;

export function setNotifyStatusProvider(p: (() => NotifyStatus) | undefined): void {
  provider = p;
}

export function notifyStatus(): NotifyStatus {
  try {
    return provider?.() ?? { unread: 0, autonomous: false, recent: [] };
  } catch {
    return { unread: 0, autonomous: false, recent: [] };
  }
}

/** One line for chat and the session context. */
export function describeNotifyStatus(s: NotifyStatus): string {
  const unread = s.unread === 0 ? 'no unread notifications' : `${s.unread} unread notification${s.unread === 1 ? '' : 's'}`;
  return `${unread}; autonomous mode is ${s.autonomous ? 'ON (J.O.B.S acts without asking; it never merges)' : 'off'}.`;
}
