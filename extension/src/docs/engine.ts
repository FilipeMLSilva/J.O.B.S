// Pure orchestration for docs re-indexation (the design notes C10): a
// debounced trigger from file-watcher events into an incremental reindex,
// plus the `J.O.B.S: Re-index docs` full-rebuild command. Kept free of the
// `vscode` API — see index.ts for the real wiring — so it's unit-testable
// with fakes the same way decide/engine.ts and incident/engine.ts are.

import type { Disposable, DocsIndexer, DocsStatusPayload, FileWatcherPort, Scheduler } from './ports.js';

export interface DocsEngineOptions {
  indexer: DocsIndexer;
  watcher: FileWatcherPort;
  scheduler: Scheduler;
  /** Coalesces a burst of saves (a `git pull` touching many files, an
   * editor writing several files at once) into one incremental reindex
   * call instead of one per file — each trigger resets the window, so the
   * reindex only fires once things go quiet. Defaults to 1500ms: long
   * enough to absorb a multi-file save, short enough that "save, then
   * search" doesn't feel stale. */
  debounceMs?: number;
  /** Best-effort logger; a failed reindex is logged, never thrown — same
   * "never break editing" rule record/capture.ts's `log` option follows. */
  log?: (message: string) => void;
}

const DEFAULT_DEBOUNCE_MS = 1500;

export class DocsReindexEngine {
  private readonly disposables: Disposable[] = [];
  private pendingTimer: unknown;

  constructor(private readonly options: DocsEngineOptions) {}

  /** Starts watching for markdown changes. Call once; `dispose()` stops it. */
  start(): void {
    this.disposables.push(this.options.watcher.onDidChangeMarkdown(() => this.scheduleIncremental()));
  }

  private scheduleIncremental(): void {
    if (this.pendingTimer !== undefined) {
      this.options.scheduler.clearTimeout(this.pendingTimer);
    }
    const debounceMs = this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.pendingTimer = this.options.scheduler.setTimeout(() => {
      this.pendingTimer = undefined;
      this.runIncremental();
    }, debounceMs);
  }

  private runIncremental(): void {
    this.options.indexer.reindexIncremental().catch((err: unknown) => {
      this.options.log?.(`incremental reindex failed — ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** `J.O.B.S: Re-index docs` — a full rebuild, run immediately rather than
   * debounced. An explicit command is never coalesced with anything;
   * `undefined` on failure, already logged. */
  async reindexFullCommand(): Promise<DocsStatusPayload | undefined> {
    try {
      return await this.options.indexer.reindexFull();
    } catch (err) {
      this.options.log?.(`full reindex failed — ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  dispose(): void {
    if (this.pendingTimer !== undefined) {
      this.options.scheduler.clearTimeout(this.pendingTimer);
      this.pendingTimer = undefined;
    }
    for (const d of this.disposables.splice(0)) {
      d.dispose();
    }
  }
}
