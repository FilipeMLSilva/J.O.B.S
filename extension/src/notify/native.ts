// ONE switch for every VS Code notification J.O.B.S raises,
// whichever of its ~200 call sites raises it. Off (`jobs.notify.vscodeNotifications`, the default): a message goes to J.O.B.S's own bell and history
// (silently), and a progress notification shows in the status bar instead. A modal message is a question, not a notification, and still shows.
// The `window` patched is J.O.B.S's OWN API object (VS Code makes one per extension), so no other extension is touched. `vscode`-free: the host passes it in.

export type Severity = 'info' | 'warning' | 'error';

type Show = (message: string, ...rest: unknown[]) => Thenable<unknown>;
type WithProgress = (options: { location: unknown; title?: string; cancellable?: boolean }, task: (...a: never[]) => Thenable<unknown>) => Thenable<unknown>;

export interface NativeWindow {
  showInformationMessage: Show;
  showWarningMessage: Show;
  showErrorMessage: Show;
  withProgress: WithProgress;
}

export interface QuietOptions {
  /** True: VS Code notifications show as before. Read at each call, so the setting takes effect at once. */
  allowed: () => boolean;
  /** Where a held message goes (the bell). Never throws. */
  record: (text: string, severity: Severity) => void;
  /** `ProgressLocation.Notification` and `ProgressLocation.Window`. */
  locations: { notification: unknown; window: unknown };
}

const modal = (rest: readonly unknown[]): boolean => {
  const first = rest[0];
  return !!first && typeof first === 'object' && (first as { modal?: unknown }).modal === true;
};

/**
 * A toast that offers the person an UNDO of something J.O.B.S just wrote (the mass "marked refined" Jira write) is the safety net of that write, so
 * it still shows when VS Code notifications are off: swallowed, the person could not know there was anything to undo. It is a button on a notification, not a popup question.
 */
const offersUndo = (rest: readonly unknown[]): boolean => rest.some((x) => typeof x === 'string' && /^undo(?![a-z])/i.test(x.trim()));

/** Patches `win` in place; returns the undo. */
export function quietNativeNotifications(win: NativeWindow, o: QuietOptions): () => void {
  const original = { info: win.showInformationMessage, warning: win.showWarningMessage, error: win.showErrorMessage, progress: win.withProgress };
  const wrap = (severity: Severity, show: Show): Show =>
    function (this: unknown, message: string, ...rest: unknown[]) {
      if (o.allowed() || modal(rest) || offersUndo(rest)) return show.call(this, message, ...rest);
      try {
        o.record(String(message ?? '').replace(/^J\.O\.B\.S:\s*/, ''), severity);
      } catch {
        // the bell never breaks the caller
      }
      // as if the person closed it: every caller already handles a dismissed notification
      return Promise.resolve(undefined);
    };
  win.showInformationMessage = wrap('info', original.info);
  win.showWarningMessage = wrap('warning', original.warning);
  win.showErrorMessage = wrap('error', original.error);
  win.withProgress = function (this: unknown, options, task) {
    if (o.allowed() || options?.location !== o.locations.notification) return original.progress.call(this, options, task);
    return original.progress.call(this, { ...options, location: o.locations.window, cancellable: false }, task);
  };
  return () => {
    win.showInformationMessage = original.info;
    win.showWarningMessage = original.warning;
    win.showErrorMessage = original.error;
    win.withProgress = original.progress;
  };
}

/** Messages held before the bell exists (start-up), handed to it once it does. */
export class EarlyMessages {
  private held: { text: string; severity: Severity }[] = [];
  private sink: ((text: string, severity: Severity) => void) | undefined;
  push(text: string, severity: Severity): void {
    if (this.sink) this.sink(text, severity);
    else if (this.held.length < 20) this.held.push({ text, severity });
  }
  attach(sink: (text: string, severity: Severity) => void): void {
    this.sink = sink;
    for (const m of this.held.splice(0)) {
      try {
        sink(m.text, m.severity);
      } catch (err) {
        console.log(`[jobs-notify] a message from the start could not be shown: ${err instanceof Error ? err.message : String(err)}`); // a message never stops the start
      }
    }
  }
}
