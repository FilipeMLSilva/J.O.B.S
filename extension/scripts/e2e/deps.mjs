// What each feature needs to have happened before it, so `--only F13` works on its own. The first-run wizard (F02) is the only
// way the account (the Jira and Confluence connector) gets configured in the throwaway profile, so every feature that reads or
// writes Jira lists it. F07 and F08 also need the Inbox's baseline poll (F06): a pull request first seen raises no toast, and the
// bell has nothing to show until a toast was raised. A prerequisite runs for real and appears in the report, marked as one.
export const PREREQ = {
  F04: ['F02'],
  F06: ['F02'],
  F07: ['F02', 'F06'],
  F08: ['F02', 'F06', 'F07'],
  F09: ['F02'],
  F10: ['F02'],
  F11: ['F02', 'F06'],
  F12: ['F02'],
  F13: ['F02'],
  F16: ['F02'],
  F17: ['F02'],
  'F18-dark': ['F02'],
  'F18-light': ['F02'],
  J01: ['F02'],
  J02: ['F02'],
};

/** The ids to run for `--only`: the ones asked for plus their prerequisites, and for each prerequisite who asked for it. */
export function expandOnly(only, { prereq = true } = {}) {
  const ids = new Set(only);
  const why = {};
  if (prereq) {
    const add = (id, asker) => {
      for (const p of PREREQ[id] ?? []) {
        if (!ids.has(p)) why[p] = asker;
        ids.add(p);
        add(p, asker);
      }
    };
    for (const id of only) add(id, id);
  }
  return { only: [...ids], why };
}
