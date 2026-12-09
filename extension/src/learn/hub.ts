// E6: a tiny module-level seam so a file that cannot import the recorder's
// wiring (lmtools/register.ts) can hand it a trace line. Free of `vscode`.
// Until `learn/index.ts` binds a recorder, every call is a no-op.

import type { UsageRecorder } from './usage.js';

let recorder: UsageRecorder | undefined;

export function bindUsageRecorder(r: UsageRecorder | undefined): void {
  recorder = r;
}

/** Feed one `[jobs-lmtools] <tool> ok|refused|failed` trace line to the usage record. */
export function noteToolTrace(line: string): void {
  void recorder?.noteToolTrace(line);
}

/** Feed one executed `jobs.*` command id to the usage record. */
export function noteCommandRun(id: string): void {
  void recorder?.noteCommand(id);
}
