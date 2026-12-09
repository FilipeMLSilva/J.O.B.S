// Duration formatting for the briefing panel — kept as a pure, tested
// function here; the same algorithm is duplicated inline in the webview's
// own vanilla-JS render script (webviewHtml.ts) since a webview cannot
// import a TS module, the same duplication convention decide/webviewHtml.ts
// already uses for its keyboard handling (tested once as TS logic in
// engine.ts's `keyToAnswer`, reimplemented directly in the page script).
// webviewHtml.test.ts asserts the inline copy exists and matches this
// file's own test cases' expected strings, so a change to one that forgets
// the other fails a test rather than silently drifting.
//
// Rust never formats a duration itself (briefing.rs hands over raw
// milliseconds) — this keeps "IBM Plex Mono for numbers" a presentation
// concern, not something jobs-record needs to know about.

/** `2h 14m`, `48m`, `2d`, `<1m`, `0m` — never more than two units. A true
 * zero (e.g. a project touched by exactly one event, so no span was ever
 * observed — see jobs-record's own honesty rule against fabricating a
 * duration) prints as `0m`; a genuine positive duration that merely rounds
 * under a minute prints as `<1m` instead, so the two are never shown as
 * the same string. */
export function formatDuration(ms: number): string {
  if (ms <= 0) {
    return '0m';
  }
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) {
    return '<1m';
  }
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${minutes}m`;
}
