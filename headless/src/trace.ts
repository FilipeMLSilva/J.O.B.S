// The headless host's own trace file (`headless-trace.log` in the J.O.B.S storage folder), one line per event, next to the
// `submission.md` a pipeline run writes. Best effort: the sidecar keeps its own trace.

import * as fs from 'node:fs';
import * as path from 'node:path';

export const TRACE_FILE = 'headless-trace.log';

export function appendTrace(storagePath: string, line: string): void {
  try {
    fs.mkdirSync(storagePath, { recursive: true });
    fs.appendFileSync(path.join(storagePath, TRACE_FILE), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // The trace is best effort; the sidecar keeps its own.
  }
}
