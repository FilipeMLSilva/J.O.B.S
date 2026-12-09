// ONE busy language for every
// J.O.B.S page (injected by the documentShell, ui/theme.ts). The rules:
//   - an act the person pressed: its own button is busy (the pressed spinner, ui/pressFeedback.ts; a host-drawn busy button carries the same class), its
//     label the "-ing…" verb; no second line repeats it;
//   - work with no button of its own (a read, a draft, a sync): ONE status line, `busyLine`, the spinner first, the words ending in "…";
//   - an outcome: one line in the same place, ending in "." (never "…");
//   - a part of the page still loading: the `skel` shimmer; a step under way: the `pline` running line;
//   - one spinner (`jobs-spin`, 0.9 s), one line (`jobs-line`, 1.2 s), one shimmer (`jobs-shimmer`, 1.4 s); motion only when the person allows it.
// Colours are the element's own (`currentColor`) or the running blue (`--queue-blue`). Pure strings.

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ESC[c]!);

/** The spinner, inline before words. */
export const SPIN = '<i class="spin" aria-hidden="true"></i>';

/** Words of work under way end in "…" (a trailing "." or "..." becomes "…"). */
export function busyText(text: string): string {
  const t = text.trim().replace(/(?:\.{1,3}|…)+$/, '');
  return t ? `${t}…` : 'Working…';
}

/** The one status line for work under way that has no busy button of its own. */
export function busyLine(text: string, cls = ''): string {
  return `<p class="busy${cls ? ` ${cls}` : ''}" role="status" aria-live="polite">${SPIN}${esc(busyText(text))}</p>`;
}

/** Placeholder rows while a list loads (`n` lines of shimmer). */
export function skeleton(n = 3): string {
  return `<div class="skel-list" aria-busy="true" aria-label="Loading">${'<i class="skel"></i>'.repeat(Math.max(1, n))}</div>`;
}

export const BUSY_CSS = [
  '.spin { display: inline-block; flex: none; width: 11px; height: 11px; border-radius: 50%; vertical-align: -1px; margin-right: 8px; background: conic-gradient(currentColor 0 90deg, color-mix(in srgb, currentColor 28%, transparent) 90deg 360deg); -webkit-mask: radial-gradient(circle, transparent 3px, currentColor 3.5px); mask: radial-gradient(circle, transparent 3px, currentColor 3.5px); }',
  '.busy { display: flex; align-items: center; color: var(--queue-blue); }',
  '[aria-busy="true"] { cursor: progress; }',
  '.pline { position: relative; overflow: hidden; height: 3px; border-radius: 2px; background: color-mix(in srgb, var(--queue-blue) 22%, transparent); }',
  ".pline::after { content: ''; position: absolute; top: 0; bottom: 0; left: 0; width: 30%; border-radius: 2px; background: var(--queue-blue); }",
  '.skel-list { display: flex; flex-direction: column; gap: 10px; padding: 6px 0; }',
  '.skel { display: block; height: 12px; border-radius: 6px; background: linear-gradient(90deg, color-mix(in srgb, currentColor 8%, transparent) 0%, color-mix(in srgb, currentColor 16%, transparent) 50%, color-mix(in srgb, currentColor 8%, transparent) 100%); background-size: 200% 100%; }',
  '.skel:nth-child(3n+2) { width: 78%; } .skel:nth-child(3n) { width: 64%; }',
  '@media (prefers-reduced-motion: no-preference) { .spin { animation: jobs-spin 0.9s linear infinite; } .pline::after { animation: jobs-line 1.2s ease-in-out infinite; } .skel { animation: jobs-shimmer 1.4s ease-in-out infinite; } }',
  '@keyframes jobs-spin { to { transform: rotate(360deg); } }',
  '@keyframes jobs-line { 0% { transform: translateX(-100%); } 100% { transform: translateX(340%); } }',
  '@keyframes jobs-shimmer { 0% { background-position: 100% 0; } 100% { background-position: -100% 0; } }',
].join('\n');
