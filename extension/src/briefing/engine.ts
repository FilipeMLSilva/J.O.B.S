// Milestone B4's on-open flow (the design notes): pure logic behind the
// briefing panel, free of `vscode` so it is unit testable with fakes
// (fakePorts.ts) — panel.ts/index.ts are the production wiring, never
// imported by a test, same split as decide/engine.ts vs decide/panel.ts.
//
// This is the *only* place in the extension that decides the briefing's
// window and calls `briefing/build` — everything else (the panel, the
// render script) only ever reads the `BriefingResult` it returns. Building
// it is one RPC round trip; jobs-record's `build_briefing` does every
// other computation entirely offline (B4's own breakpoint: 0 model calls —
// see briefingIntegration.test.ts for the end-to-end proof of that).

import type { BriefingResult } from './types.js';
import type { BriefingSidecar, BriefingState, Clock } from './ports.js';

/** First-run default window, before any `lastOpenAt` is on record — "since
 * yesterday", the same framing the UX reference (the design notes)
 * uses for the sidebar's brief line. */
export const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

const LAST_OPEN_KEY = 'jobs.briefing.lastOpenAt';

export class BriefingEngine {
  constructor(
    private readonly sidecar: BriefingSidecar,
    private readonly clock: Clock = Date.now,
  ) {}

  /** One `briefing/build` round trip. `sidecarDownMs` defaults to 0 —
   * "nothing currently known to attribute to the sidecar being down",
   * never a guess (see `openBriefing`'s doc for the fuller reasoning). */
  async build(storagePath: string, sinceMs: number, nowMs: number, sidecarDownMs = 0): Promise<BriefingResult> {
    return this.sidecar.request<BriefingResult>('briefing/build', {
      storagePath,
      sinceMs,
      nowMs,
      sidecarDownMs,
    });
  }

  /**
   * The on-open flow: reads the previous session's `lastOpenAt` from
   * `state` (defaulting to `DEFAULT_WINDOW_MS` ago on a first run), builds
   * the briefing for the window between it and now, then records `now` as
   * the new `lastOpenAt` so the *next* open's window starts here rather
   * than drifting back to the default every time.
   *
   * `sidecarDownMs` is always passed as 0 from this flow. That is a
   * deliberate, documented gap rather than an oversight: telling "the
   * sidecar was not running" apart from ordinary idle silence needs a
   * heartbeat written *while the extension was last active* and read back
   * *after* a restart — a signal this milestone's file territory
   * (`extension/src/briefing/` plus one line in `extension.ts`) has
   * nowhere to record, since writing it would mean extending
   * `sidecarManager.ts` or `extension.ts`'s `deactivate()`, both outside
   * B4's scope. The plumbing for a real value is already there end to end
   * (`build`'s `sidecarDownMs` param, `briefing_rpc.rs`,
   * `jobs_record::briefing`'s golden tests) — a later milestone that adds
   * the heartbeat only has to compute a number and pass it in.
   */
  async openBriefing(storagePath: string, state: BriefingState): Promise<BriefingResult> {
    const nowMs = this.clock();
    const sinceMs = state.get<number>(LAST_OPEN_KEY) ?? nowMs - DEFAULT_WINDOW_MS;
    const briefing = await this.build(storagePath, sinceMs, nowMs, 0);
    await state.update(LAST_OPEN_KEY, nowMs);
    return briefing;
  }
}
