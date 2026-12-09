// "a button with no handler fails the build". Pure over source text: the acts the cockpit and PO webviews
// draw (`data-act="x"` literals, and the `{ id: 'x', label: ... }` buttons of the focus card) against the acts their message routers handle
// (`case 'x'`, `=== 'x'`, a `new Set([...])` of acts). An act `n-x` is the notification view's `x` (the page posts `op: x`).

export interface Src {
  rel: string;
  text: string;
}

const UI_DIRS = /^(cockpit|po|itsm|notify)\//;

/** The acts drawn, each with the files that draw it. */
export function actsDrawn(sources: readonly Src[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (act: string, rel: string): void => void out.set(act, [...(out.get(act) ?? []), rel]);
  for (const f of sources.filter((s) => UI_DIRS.test(s.rel))) {
    for (const m of f.text.matchAll(/data-act="([a-z0-9-]+)"/g)) add(m[1]!, f.rel);
    // The PO views draw most buttons through `btn(label, { act: <name>, ... })`, which has no `data-act="` literal in the source.
    for (const m of f.text.matchAll(/\bact: '([a-z0-9-]+)'/g)) add(m[1]!, f.rel);
    if (f.rel === 'cockpit/focus.ts') {
      // The focus card's buttons are `{ id: 'x', label: ... }`; the tab list (`TABS`) has the same shape but is drawn with data-act="tab".
      const tabs = /export const TABS[\s\S]*?\];/.exec(f.text);
      const text = tabs ? f.text.replace(tabs[0], '') : f.text;
      for (const m of text.matchAll(/\bid: '([a-z0-9-]+)',\s*label:/g)) add(m[1]!, f.rel);
    }
  }
  return out;
}

/** Every act a router names: a `case`, a comparison, or a member of a Set of acts. */
export function actsHandled(sources: readonly Src[]): Set<string> {
  const all = sources.filter((s) => UI_DIRS.test(s.rel)).map((s) => s.text).join('\n');
  const handled = new Set<string>();
  for (const m of all.matchAll(/case '([a-z0-9-]+)'/g)) handled.add(m[1]!);
  for (const m of all.matchAll(/[=!]==\s*'([a-z0-9-]+)'/g)) handled.add(m[1]!);
  for (const m of all.matchAll(/new Set(?:<[^>]*>)?\(\[([^\]]*)\]/g)) for (const q of m[1]!.matchAll(/'([a-z0-9-]+)'/g)) handled.add(q[1]!);
  return handled;
}

/** The drawn acts nothing handles. Empty when every button does something. */
export function unhandledActs(sources: readonly Src[]): { act: string; files: string[] }[] {
  const handled = actsHandled(sources);
  return [...actsDrawn(sources)].filter(([act]) => !handled.has(act) && !(act.startsWith('n-') && handled.has(act.slice(2)))).map(([act, files]) => ({ act, files: [...new Set(files)] }));
}
