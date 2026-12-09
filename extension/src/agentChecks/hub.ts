// Where the Agents screen finds the agent checks' ports. lmtools/register.ts registers the checks once and hands the deps getter here (as roster/scaffold.ts
// holds the Scaffold port), so the screen and the `jobs_checkAgent` tool read the SAME ports. A leaf: `vscode`-free, nothing imported but a type.

import type { CheckDeps } from './tool.js';

/** What the Agents screen's check line needs: it only reads results, so it works before the model services are up. */
export type ReadOnlyCheckDeps = Pick<CheckDeps, 'fixtures' | 'store' | 'agentText'>;

let getter: (() => CheckDeps | undefined) | undefined;
let readGetter: (() => ReadOnlyCheckDeps | undefined) | undefined;

export function setAgentChecksDeps(fn: (() => CheckDeps | undefined) | undefined, read?: () => ReadOnlyCheckDeps | undefined): void {
  getter = fn;
  readGetter = read;
}

/** The ports the screen reads results with (the full deps when the model services are up, else the read-only subset), or undefined (not registered yet). Never throws. */
export function agentChecksDeps(): ReadOnlyCheckDeps | undefined {
  try {
    return getter?.() ?? readGetter?.();
  } catch {
    return undefined;
  }
}
