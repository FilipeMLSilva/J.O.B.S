// `J.O.B.S: Pause record` / `J.O.B.S: Resume record` — the pure logic
// (the design notes B8). Both are one call on the existing `RecordCapture`,
// which writes a marked pause/resume event so the timeline shows a gap
// rather than an idle day. Free of `vscode`; panel wiring is in
// extension.ts.

export interface PausableCapture {
  pause(): void;
  resume(): void;
}

export interface PauseNotifier {
  info(message: string): void;
}

export class RecordPauseController {
  private paused = false;

  constructor(
    private readonly capture: PausableCapture,
    private readonly notifier: PauseNotifier,
  ) {}

  get isPaused(): boolean {
    return this.paused;
  }

  pause(): void {
    if (this.paused) {
      this.notifier.info('J.O.B.S is already paused. Use "J.O.B.S: Resume record" to carry on.');
      return;
    }
    this.capture.pause();
    this.paused = true;
    this.notifier.info('J.O.B.S record paused. The timeline will show a marked gap.');
  }

  resume(): void {
    if (!this.paused) {
      this.notifier.info('J.O.B.S record is not paused.');
      return;
    }
    this.capture.resume();
    this.paused = false;
    this.notifier.info('J.O.B.S record resumed.');
  }
}
