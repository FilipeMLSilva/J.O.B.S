// The incident toast/command's injectable seams (the design notes B7's TS
// milestone: "a toast ... with Open / Reveal in folder, and a `J.O.B.S:
// Open incident reports` command. It never sends anything anywhere.").
// Same "narrow slice, vscode-free" style as decide/ports.ts, so engine.ts
// stays unit-testable with fakes and never imports `vscode` itself.

/** Reveals a path in the OS file browser (Explorer/Finder). */
export interface FileRevealer {
  reveal(path: string): Promise<void>;
}

/** Opens a file for reading in the editor. */
export interface FileOpener {
  open(path: string): Promise<void>;
}

/** The non-blocking toast fired once a breakage report has been written to
 * disk. Returns which action the viewer picked, or `undefined` if they
 * dismissed it — a fake in tests can simulate any of the three. Same
 * "never blocking" rule as decide/ports.ts's `Notifier` (A7 "Kinks ironed
 * out" #14): this is a toast pointing at the report, never a modal, and
 * nothing here ever transmits the report anywhere.
 */
export interface IncidentNotifier {
  notifyReportReady(reportPath: string): Promise<'open' | 'reveal' | undefined>;
}
