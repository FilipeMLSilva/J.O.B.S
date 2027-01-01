// `J.O.B.S: Pause record` / `J.O.B.S: Resume record` — the pure logic
// (the design notes B8). Both are one call on the existing `RecordCapture`,
// which writes a marked pause/resume event so the timeline shows a gap
// rather than an idle day. Free of `vscode`; panel wiring is in
// extension.ts.

export interface PausableCapture {
  readonly isPaused: boolean;
  pause(): void;
  resume(): void;
}

export interface PauseNotifier {
  info(message: string): void;
}

export class RecordPauseController {
  constructor(
    private readonly capture: PausableCapture,
    private readonly notifier: PauseNotifier,
  ) {}

  get isPaused(): boolean {
    return this.capture.isPaused;
  }

  pause(): void {
    if (this.isPaused) {
      this.notifier.info('J.O.B.S is already paused. Use "J.O.B.S: Resume record" to carry on.');
      return;
    }
    this.capture.pause();
    this.notifier.info('J.O.B.S record paused: nothing is recorded, in any window, until you resume it. The timeline will show a marked gap.');
  }

  resume(): void {
    if (!this.isPaused) {
      this.notifier.info('J.O.B.S record is not paused.');
      return;
    }
    this.capture.resume();
    this.notifier.info('J.O.B.S record resumed.');
  }
}
