// Every J.O.B.S page (the documentShell) answers a click on an
// action button at once: the button reads pressed, with a small spinner, and a second click on it starts nothing until the page is drawn again (the
// host's answer replaces the button) or a few seconds pass (an act that draws nothing: a chat opened, a browser page). Buttons that already turn busy
// themselves (`data-busy`), menus, tabs, pickers, toggles and rows are left as they are. The colours are the button's own (`currentColor`).

/** The buttons that run an act: the cockpit's, PO's, Settings', the wizard's. */
const ACTION_BUTTONS = 'button.act, button.pg-btn, button.start, button.chip-btn, button.grpact, button.slogin, button.pg-rst';
/** Inside these the click only opens, picks or toggles something on the page. */
const NOT_AN_ACT = '[data-busy], [role="tab"], [role^="menuitem"], [role="option"], [aria-haspopup], [aria-pressed], [aria-expanded], [data-data="tick"], [data-act="select"], [data-act="po-sort-open"], [data-act="po-suggest"], [data-act="po-pick"], [data-act="po-goto"], [data-po-goto]';

/** How long a pressed button waits for the page to answer before it is pressable again. */
export const PRESS_HOLD_MS = 2500;

export const PRESS_CSS = [
  'button.pressed { cursor: progress; opacity: 0.72; }',
  'button.pressed::after { content: ""; display: inline-block; width: 0.8em; height: 0.8em; margin: 0 0 -0.1em 0.5em; border-radius: 50%; background: conic-gradient(currentColor 0 90deg, color-mix(in srgb, currentColor 25%, transparent) 90deg 360deg); -webkit-mask: radial-gradient(circle, transparent 0.25em, currentColor 0.28em); mask: radial-gradient(circle, transparent 0.25em, currentColor 0.28em); }',
  // The one spinner motion of every page (ui/busy.ts `jobs-spin`)
  '@media (prefers-reduced-motion: no-preference) { button.pressed::after { animation: jobs-spin 0.9s linear infinite; } }',
  `:is(${ACTION_BUTTONS}):active:not(:disabled) { transform: translateY(1px); }`,
].join('\n');

/** Runs first (capture), before a page's own click handler: a second click on a pressed button never reaches it. */
export const PRESS_SCRIPT: readonly string[] = [
  '  (() => {',
  `    const SEL = ${JSON.stringify(ACTION_BUTTONS)}, SKIP = ${JSON.stringify(NOT_AN_ACT)}, HOLD = ${PRESS_HOLD_MS};`,
  '    document.addEventListener("click", (e) => {',
  '      const b = e.target && e.target.closest ? e.target.closest(SEL) : null;',
  '      if (!b || b.disabled || b.matches(SKIP)) return;',
  '      if (b.classList.contains("pressed")) { e.preventDefault(); e.stopImmediatePropagation(); return; }',
  '      b.classList.add("pressed"); b.setAttribute("aria-busy", "true");',
  '      setTimeout(() => { b.classList.remove("pressed"); b.removeAttribute("aria-busy"); }, HOLD);',
  '    }, true);',
  '  })();',
];
