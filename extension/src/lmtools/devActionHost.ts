// The engine is built before the language-model tools are registered (and their deps exist), so the Developer's action ports are resolved LAZILY: `register.ts` sets the real ones
// (`lmToolActionPorts`) once its deps are built; until then every action is refused ("not ready"), never run. `vscode`-free.

import type { ActionGate, ActionPorts } from '../devagent/pipeline/devActions.js';

let current: ActionPorts | undefined;

export function setDevActionPorts(p: ActionPorts | undefined): void {
  current = p;
}

const NOT_READY = 'the tools are not ready in this window yet, so the action was not run';

/** What the engine is given: delegates to the ports `register.ts` set, at call time. */
export const lazyActionPorts: ActionPorts = {
  async gate(tool, input): Promise<ActionGate> {
    return current ? current.gate(tool, input) : { kind: 'refuse', reason: NOT_READY };
  },
  async run(tool, input) {
    return current ? current.run(tool, input) : { ok: false, text: NOT_READY };
  },
};
