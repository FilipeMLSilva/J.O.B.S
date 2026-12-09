// Two small pure helpers of the Mechanism page's write path (no `vscode`, so a test drives them):
// the write queue, and the record of which setting writes came from the page itself.

/** One promise queue: a job runs after the one before it; a failed job rejects only its own caller and does not stop the next. */
export function createQueue(): <T>(job: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(job: () => Promise<T>): Promise<T> => {
    const run = tail.then(job, job);
    // The tail swallows the failure (the caller of `run` still sees it), so the queue never wedges and never leaks an unhandled rejection of its own.
    tail = run.catch(() => undefined);
    return run;
  };
}

/** How long after a write ends VS Code's change event for it may still arrive (the event can follow the write's own promise). */
export const OWN_WRITE_GRACE_MS = 1500;

/**
 * Which setting changes were made by the page itself. A change the page made already shows in its row (the answer carries the Saved flash), so the full
 * re-render (sidecar request, model probe, scroll, focus, drafts) is only for a change from outside: settings.json, another window.
 */
export class OwnWrites {
  private readonly active = new Map<string, number>();
  private readonly until = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  begin(key: string): void {
    this.active.set(key, (this.active.get(key) ?? 0) + 1);
  }

  end(key: string): void {
    const n = (this.active.get(key) ?? 1) - 1;
    if (n <= 0) this.active.delete(key);
    else this.active.set(key, n);
    this.until.set(key, this.now() + OWN_WRITE_GRACE_MS);
  }

  isOwn(key: string): boolean {
    if ((this.active.get(key) ?? 0) > 0) return true;
    return this.now() < (this.until.get(key) ?? 0);
  }

  /** True when at least one of the changed keys was not written by the page. */
  anyOutside(changedKeys: readonly string[]): boolean {
    return changedKeys.some((k) => !this.isOwn(k));
  }
}

/** A store whose writes are recorded in `own`. Reads and every other member come from `inner`. */
export function recordingStore<S extends { write(key: string, value: unknown): Promise<void> }>(inner: S, own: OwnWrites): S {
  return Object.assign(Object.create(inner) as S, {
    write: async (key: string, value: unknown): Promise<void> => {
      own.begin(key);
      try {
        await inner.write(key, value);
      } finally {
        own.end(key);
      }
    },
  });
}
