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

export class ControlEngine {
  constructor(
    private readonly sidecar: ControlSidecar,
    private readonly view: ControlView,
    private readonly notifier: ControlNotifier,
  ) {}

  /** `control/stopAll`: cancels every running pipeline and latches the switch. */
  async stopAll(): Promise<void> {
    try {
      const result = await this.sidecar.request<StopAllResult>('control/stopAll', {});
      this.view.render({ kind: 'known', stopped: true, runningCount: 0 });
      this.notifier.info(
        result.cancelledCount === 1
          ? 'J.O.B.S stopped 1 running task. Nothing runs until you resume.'
          : `J.O.B.S stopped ${result.cancelledCount} running tasks. Nothing runs until you resume.`,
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
