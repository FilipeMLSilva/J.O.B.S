// The wire shape of `briefing/build`'s result — mirrors
// jobs-core/src/briefing_rpc.rs's `briefing_to_json` field for field
// (the design notes, milestone B4). Every field here is camelCase because
// briefing_rpc.rs builds the response by hand with `json!`, the same
// convention record_rpc.ts/decision's types.ts already use for their own
// RPC wrapper shapes.

export interface LeftOff {
  /** Best-effort project name read off the file path — `null` when no
   * directory segment could be read (see jobs-record/src/briefing.rs's
   * `project_from_path`). */
  project: string | null;
  file: string;
  /** The branch checked out at the time, if any `git_branch` event has
   * ever been recorded — `null` is an honest "not recorded", not "main". */
  branch: string | null;
  at: number;
}

export interface ProjectTime {
  project: string;
  ms: number;
}

export type NotRecordedReason = 'paused' | 'sidecar_down';

export interface NotRecordedGap {
  reason: NotRecordedReason;
  ms: number;
}

export interface OpenThread {
  project: string;
  lastAt: number;
  idleMs: number;
}

/** Sorted the way the Rust side already sorts them: `projectTime` by `ms`
 * descending, `openThreads` by `lastAt` descending — this side never
 * re-sorts. */
export interface BriefingResult {
  sinceMs: number;
  nowMs: number;
  leftOff: LeftOff | null;
  projectTime: ProjectTime[];
  notRecorded: NotRecordedGap[];
  openThreads: OpenThread[];
  pendingCount: number;
  eventCount: number;
}
