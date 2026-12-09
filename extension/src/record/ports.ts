// record/*'s injectable seams (the design notes, milestone B3). Every port
// here is an interface capture.ts's pure logic depends on; the real
// `vscode`-backed implementations live in vscodeSources.ts (never imported
// by a test, same split as bridge.ts/vscodeLmModelProvider.ts and
// wizard/vscodePorts.ts), and test fakes live in fakePorts.ts. No file in
// this directory except vscodeSources.ts and index.ts imports `vscode`.

export interface Disposable {
  dispose(): void;
}

export interface FileEventPort {
  onDidOpenTextDocument(cb: (filePath: string) => void): Disposable;
  onDidSaveTextDocument(cb: (filePath: string) => void): Disposable;
}

export interface GitEventPort {
  onDidChangeBranch(cb: (branch: string) => void): Disposable;
  onDidCommit(cb: (hash: string) => void): Disposable;
}

export interface TerminalEventPort {
  /** Fires once per terminal, when it opens (or once per already-open
   * terminal, at capture start) — `hasShellIntegration` decides whether the
   * terminal will ever produce a `terminal_command` event or is recorded as
   * not-observable instead (Kink #16). */
  onDidStartTerminal(cb: (terminalId: string, hasShellIntegration: boolean) => void): Disposable;
  onDidRunCommand(cb: (terminalId: string, commandLine: string) => void): Disposable;
}

/** Returns Unix milliseconds. Injectable so tests are deterministic instead
 * of racing real wall-clock time. */
export type Clock = () => number;
