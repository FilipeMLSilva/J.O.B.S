// Test doubles for docs/* — mirrors record/fakePorts.ts and
// incident/fakePorts.ts's shape: enough behaviour to drive engine.ts
// through its real branches without touching `vscode` or a real sidecar.

import type { Disposable, DocsIndexer, DocsStatusPayload, FileWatcherPort, Scheduler } from './ports.js';

export class FakeFileWatcher implements FileWatcherPort {
  private listeners: Array<() => void> = [];

  onDidChangeMarkdown(cb: () => void): Disposable {
    this.listeners.push(cb);
    return {
      dispose: () => {
        this.listeners = this.listeners.filter((listener) => listener !== cb);
      },
    };
  }

  /** Test helper: simulate a markdown file being created, changed or
   * deleted somewhere in the workspace. */
  fire(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  get listenerCount(): number {
    return this.listeners.length;
  }
}

const EMPTY_STATUS: DocsStatusPayload = { lastIndexed: null, fileCount: 0, chunkCount: 0, staleCount: 0 };

export class FakeDocsIndexer implements DocsIndexer {
  fullCalls = 0;
  incrementalCalls = 0;
  failNext: 'full' | 'incremental' | undefined;

  async reindexFull(): Promise<DocsStatusPayload> {
    this.fullCalls += 1;
    if (this.failNext === 'full') {
      this.failNext = undefined;
      throw new Error('planted full reindex failure');
    }
    return EMPTY_STATUS;
  }

  async reindexIncremental(): Promise<DocsStatusPayload> {
    this.incrementalCalls += 1;
    if (this.failNext === 'incremental') {
      this.failNext = undefined;
      throw new Error('planted incremental reindex failure');
    }
    return EMPTY_STATUS;
  }
}

/** A scheduler tests fully control: `setTimeout` records the callback
 * instead of waiting out real milliseconds, and `flush()` runs whatever is
 * currently pending — done by hand rather than pulling in a fake-timers
 * dependency for one small interface. */
export class FakeScheduler implements Scheduler {
  private nextHandle = 1;
  private pending = new Map<number, { cb: () => void; ms: number }>();

  setTimeout(cb: () => void, ms: number): unknown {
    const handle = this.nextHandle++;
    this.pending.set(handle, { cb, ms });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** The delay most recently scheduled, or `undefined` if nothing is
   * pending — lets a test assert the debounce window without needing a
   * handle. */
  get lastDelayMs(): number | undefined {
    const values = Array.from(this.pending.values());
    return values.length > 0 ? values[values.length - 1].ms : undefined;
  }

  /** Fires every callback currently scheduled, as if its delay had elapsed. */
  flush(): void {
    const scheduled = Array.from(this.pending.values());
    this.pending.clear();
    for (const { cb } of scheduled) {
      cb();
    }
  }
}
