// Why J.O.B.S is stopped, when J.O.B.S stopped itself (a credit cap): the Resume chip says so instead of appearing with no word. The person's
// own Stop all and every Resume clear it. In memory: after a restart the sidecar's latch still stands, and the chip falls back to its plain words.

let reason: string | undefined;

export function setStopReason(text: string | undefined): void {
  reason = text?.trim() || undefined;
}

export function stopReason(): string | undefined {
  return reason;
}
