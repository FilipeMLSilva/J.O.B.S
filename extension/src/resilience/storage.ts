// Writes to J.O.B.S storage that survive a moment's refusal (the design notes, F7, F9). On Windows an antivirus scan or an indexer
// holds a file open for a few milliseconds and the write fails with EBUSY/EPERM/EACCES ("Acesso negado"); the same write a moment
// later works. Bounded (`retry.storage.attempts`), transient codes only, an error that names the cause and the next step when it
// gives up, and a report whenever a retry fired, even when it worked. A file that cannot be read back is moved aside, never
// silently replaced. `vscode`-free; the Rust twin is `jobs_resilience::retry_io`.

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { resilience, type ResilienceSink } from './report.js';
import { tunable } from './tunables.js';

const TRANSIENT_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN', 'EMFILE', 'ENFILE']);

export function isTransientFsError(err: unknown): boolean {
  return TRANSIENT_CODES.has((err as NodeJS.ErrnoException | undefined)?.code ?? '');
}

function nextStep(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOSPC') return 'Next step: free some disk space and try again.';
  if (code === 'ENOENT') return 'Next step: the storage folder or its parent is missing; check the folder exists and the drive is connected.';
  return 'Next step: close anything that has the J.O.B.S storage folder open (an editor, a backup or antivirus scan), check the folder is not read-only, and try again.';
}

function describe(what: string, tries: number, err: unknown): Error {
  const e = new Error(`${what} could not be written after ${tries} ${tries === 1 ? 'try' : 'tries'}: ${err instanceof Error ? err.message : String(err)}. ${nextStep(err)}`);
  (e as { cause?: unknown }).cause = err;
  return e;
}

const waitMs = (tries: number): number => Math.min(1000, tunable('retry.storage.baseMs') * 2 ** (tries - 1));

function done(sink: ResilienceSink, what: string, tries: number, failed: unknown | undefined, err?: unknown): void {
  if (tries === 1 && failed === undefined) return;
  sink.report({ kind: 'storage_write_retry', outcome: err === undefined ? 'recovered' : 'gave-up', attempts: tries, subject: what, via: tries > 1 ? 'retry' : 'none', stage: 'storage', ...(failed !== undefined ? { sample: failed instanceof Error ? failed.message : String(failed) } : {}) });
}

/** Run a synchronous write; `what` is a short store name for the report (`viewers seen`), never a path. */
export function retryFsSync<T>(what: string, op: () => T, sink: ResilienceSink = resilience): T {
  const attempts = tunable('retry.storage.attempts');
  let first: unknown;
  for (let tries = 1; ; tries++) {
    try {
      const v = op();
      done(sink, what, tries, first);
      return v;
    } catch (err) {
      first ??= err;
      if (!isTransientFsError(err) || tries >= attempts) {
        done(sink, what, tries, first, err);
        throw describe(what, tries, err);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs(tries));
    }
  }
}

export async function retryFs<T>(what: string, op: () => Promise<T>, sink: ResilienceSink = resilience): Promise<T> {
  const attempts = tunable('retry.storage.attempts');
  let first: unknown;
  for (let tries = 1; ; tries++) {
    try {
      const v = await op();
      done(sink, what, tries, first);
      return v;
    } catch (err) {
      first ??= err;
      if (!isTransientFsError(err) || tries >= attempts) {
        done(sink, what, tries, first, err);
        throw describe(what, tries, err);
      }
      await new Promise((r) => setTimeout(r, waitMs(tries)));
    }
  }
}

/** Write a file the safe way: a temp file, then a rename, each retried. The old file survives a failure. */
export async function writeAtomic(what: string, file: string, text: string, sink: ResilienceSink = resilience): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await retryFs(what, () => fsp.writeFile(tmp, text, 'utf8'), sink);
  await retryFs(what, () => fsp.rename(tmp, file), sink);
}

export function writeFileSyncResilient(what: string, file: string, text: string, sink: ResilienceSink = resilience): void {
  retryFsSync(what, () => fs.writeFileSync(file, text), sink);
}

/**
 * A stored file that exists but cannot be understood: move it aside (`<file>.corrupt-<time>`) so the fallback (a fresh state) does
 * not overwrite the evidence, and report it. Returns the new path, or undefined when even that failed.
 */
export function quarantine(what: string, file: string, reason: string, sink: ResilienceSink = resilience, now: () => number = Date.now): string | undefined {
  const target = `${file}.corrupt-${now()}`;
  try {
    fs.renameSync(file, target);
  } catch {
    return undefined;
  }
  sink.report({ kind: 'storage_write_retry', outcome: 'fell-back', attempts: 1, subject: what, via: 'skip', stage: 'storage', sample: `unreadable: ${reason}` });
  return target;
}
