// Pure logic behind `J.O.B.S: Stop everything` / `J.O.B.S: Resume`
// (the design notes B2). The switch itself lives in the sidecar
// (`jobs-core/src/control.rs`); this only calls `control/stopAll|start|
// status` and reflects the answer in the status bar. It never assumes: if
// the sidecar cannot be asked, the view says `unavailable` rather than
// "stopped" or "running".

import type { ControlNotifier, ControlSidecar, ControlState, ControlView } from './ports.js';

interface StopAllResult {
  cancelledCount: number;
}

interface StatusResult {
  stopped: boolean;
  runningCount: number;
}

/** Status bar text for a ControlState. Pure, so the wording is tested. */
export function formatControlLabel(state: ControlState): string {
  if (state.kind === 'unavailable') return '$(question) J.O.B.S: unavailable';
  if (state.stopped) return '$(debug-stop) J.O.B.S: stopped';
  return state.runningCount > 0
    ? `$(sync~spin) J.O.B.S: ${state.runningCount} running`
    : '$(check) J.O.B.S: idle';
}

export function formatControlTooltip(state: ControlState): string {
  if (state.kind === 'unavailable') return 'J.O.B.S could not reach its sidecar to read the kill switch.';
  return state.stopped
    ? 'Everything is stopped. Click to resume.'
    : 'Click to stop everything (halts every running pipeline).';
}

/** What the extension host itself must do when the switch flips (the sidecar cannot reach the processes the host started). */
export interface ControlHooks {
  /** The switch is on: end every process tree J.O.B.S started (suites, servers, probes) and start none. Returns how many were ended. */
  onStop?(): number;
  onResume?(): void;
}

export class ControlEngine {
  constructor(
    private readonly sidecar: ControlSidecar,
    private readonly view: ControlView,
    private readonly notifier: ControlNotifier,
    private readonly hooks: ControlHooks = {},
  ) {}

  /** `control/stopAll`: cancels every running pipeline and latches the switch. */
  async stopAll(): Promise<void> {
    try {
      const result = await this.sidecar.request<StopAllResult>('control/stopAll', {});
      const killed = this.hooks.onStop?.() ?? 0;
      this.view.render({ kind: 'known', stopped: true, runningCount: 0 });
      const procs = killed ? ` and ended ${killed} command${killed === 1 ? '' : 's'} it had started (tests, servers)` : '';
      this.notifier.info(
        result.cancelledCount === 1
          ? `J.O.B.S stopped 1 running task${procs}. Nothing runs until you resume; questions, notes and reads still work.`
          : `J.O.B.S stopped ${result.cancelledCount} running tasks${procs}. Nothing runs until you resume; questions, notes and reads still work.`,
      );
    } catch (err) {
      this.view.render({ kind: 'unavailable' });
      this.notifier.error(`J.O.B.S could not confirm the stop — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** `control/start`: clears the latch so new work may start again. */
  async resume(): Promise<void> {
    try {
      await this.sidecar.request('control/start', {});
      this.hooks.onResume?.();
      await this.refresh();
      this.notifier.info('J.O.B.S resumed.');
    } catch (err) {
      this.view.render({ kind: 'unavailable' });
      this.notifier.error(`J.O.B.S could not resume — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** `control/status`: re-reads the switch and renders it. */
  async refresh(): Promise<ControlState> {
    let state: ControlState;
    try {
      const status = await this.sidecar.request<StatusResult>('control/status', {});
      state = { kind: 'known', stopped: status.stopped, runningCount: status.runningCount };
      // the switch may have been flipped elsewhere (the credit guard, another window): the host's processes follow it
      if (status.stopped) this.hooks.onStop?.();
      else this.hooks.onResume?.();
    } catch {
      state = { kind: 'unavailable' };
    }
    this.view.render(state);
    return state;
  }

  /** The status bar click: stop if running, resume if stopped. */
  async toggle(): Promise<void> {
    const state = await this.refresh();
    if (state.kind === 'known' && state.stopped) {
      await this.resume();
    } else {
      await this.stopAll();
    }
  }
}
