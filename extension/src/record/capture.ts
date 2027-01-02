// The pure orchestration layer between VS Code's own event sources
// (ports.ts defines the seam; vscodeSources.ts is the real implementation)
// and the record sink. Fully unit-testable with fake ports and a fake sink
// (fakePorts.ts) — no `vscode` import anywhere in this file
// (the design notes, milestone B3/M2).

import {
  chatPromptEvent,
  fileEvent,
  gitBranchEvent,
  gitCommitEvent,
  pauseEvent,
  resumeEvent,
  terminalCommandEvent,
  terminalNotObservableEvent,
} from './events.js';
import type { RecordSink } from './sink.js';
import type { Clock, Disposable, FileEventPort, GitEventPort, TerminalEventPort } from './ports.js';
import type { RecordEvent } from './types.js';

export interface CaptureOptions {
  sink: RecordSink;
  fileEvents: FileEventPort;
  gitEvents: GitEventPort;
  terminalEvents: TerminalEventPort;
  clock?: Clock;
  /** Best-effort logger; a failed send is logged, never thrown — a broken
   * record must never break editing (the read-only-surface standing rule
   * this system inherits). */
  log?: (message: string) => void;
  /** Whether the person paused the record, kept for every window and across a restart. Absent: this capture's own memory. */
  held?: { get(): boolean; /** False: it could not be kept, so this window remembers it alone. */ set(paused: boolean): boolean };
}

/** Wires every capture source to the sink and tracks the subscriptions for
 * `dispose()`. Chat prompt capture has no VS Code event to subscribe to —
 * `recordChatPrompt` is called directly by whatever registers the
 * `@vision` chat participant, per request (Kink #15: only prompts sent to
 * `@vision` are ever captured). */
export class RecordCapture {
  private readonly disposables: Disposable[] = [];

  /** Paused, and only this window knows. */
  private pausedHere = false;

  constructor(private readonly options: CaptureOptions) {}

  /** Paused means nothing is recorded (before, only the mark was written and the capture went on). */
  get isPaused(): boolean {
    return this.pausedHere || (this.options.held?.get() ?? false);
  }

  private now(): number {
    return (this.options.clock ?? Date.now)();
  }

  private send(event: RecordEvent, mark = false): void {
    if (!mark && this.isPaused) return;
    this.options.sink.send(event).catch((err: unknown) => {
      this.options.log?.(`failed to send event — ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  start(): void {
    this.disposables.push(
      this.options.fileEvents.onDidOpenTextDocument((filePath) => {
        this.send(fileEvent('file_open', filePath, this.now()));
      }),
      this.options.fileEvents.onDidSaveTextDocument((filePath) => {
        this.send(fileEvent('file_save', filePath, this.now()));
      }),
      this.options.gitEvents.onDidChangeBranch((branch) => {
        this.send(gitBranchEvent(branch, this.now()));
      }),
      this.options.gitEvents.onDidCommit((hash) => {
        this.send(gitCommitEvent(hash, this.now()));
      }),
      this.options.terminalEvents.onDidStartTerminal((terminalId, hasShellIntegration) => {
        if (!hasShellIntegration) {
          this.send(terminalNotObservableEvent(terminalId, this.now()));
        }
      }),
      this.options.terminalEvents.onDidRunCommand((_terminalId, commandLine) => {
        this.send(terminalCommandEvent(commandLine, this.now()));
      }),
    );
  }

  /** Records an explicit pause/resume control signal ("pause = marked gap,
   * never an idle day"). */
  pause(): void {
    this.pausedHere = !this.options.held?.set(true);
    this.send(pauseEvent(this.now()), true);
  }

  resume(): void {
    this.options.held?.set(false);
    this.pausedHere = false;
    this.send(resumeEvent(this.now()), true);
  }

  /** Called by the `@vision` chat participant's request handler (Kink #15). */
  recordChatPrompt(prompt: string): void {
    this.send(chatPromptEvent(prompt, this.now()));
  }

  dispose(): void {
    for (const d of this.disposables.splice(0)) {
      d.dispose();
    }
  }
}
