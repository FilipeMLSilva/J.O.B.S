// The three doors onto the one registry, all `vscode`-free:
//   (a) commands   `jobs.po.<id>`      `runPoCommand`   a write is asked once, in words (the UI port), then goes through `invoke`
//   (b) chat tools `jobs_po<Id>`       `poLmTools`      VS Code shows `confirmationMessages` first; Allow is the consent
//   (c) panel acts                     `panelActDispatcher`   (S1's panel calls it; the click is the consent for the text it showed)
// None of them has logic of its own: each builds a `PoCall` and calls `registry.invoke`, so the handler, its arguments and every guard are
// the same whichever door was used (registry.test.ts compares them).

import type { LmToolDef } from '../../lmtools/core.js';
import { PO_ACTIONS } from './actions.js';
import { commandIdOf, consentFor, toolNameOf, type PoActionRegistry } from './registry.js';
import type { PoActionDef, PoResult } from './types.js';

/** What a command needs from the editor: one yes/no question in plain words, and a place to say the result. */
export interface PoCommandUi {
  confirm(text: string): Promise<boolean>;
  say(text: string, level: 'info' | 'warn'): void;
}

/** `jobs.po.<id>`: runs one action as a command. Returns the result so a caller (a panel, a test) can read it. */
export async function runPoCommand(registry: PoActionRegistry, ui: PoCommandUi, id: string, args: unknown): Promise<PoResult> {
  const def = registry.get(id);
  if (!def) return say(ui, { ok: false, id, refusal: 'unknown-action', message: `There is no PO action called "${id}".` });
  const ask = registry.confirmationFor(id, args);
  if (!ask.ok) return say(ui, { ok: false, id, refusal: 'invalid', message: ask.message });
  let consent;
  if (def.kind === 'write' || def.consentWhen?.(ask.params)) {
    if (!(await ui.confirm(ask.text))) return say(ui, { ok: false, id, refusal: 'no-consent', message: 'Declined. Nothing was written.' });
    consent = consentFor('command-confirmed', ask.text);
  }
  return say(ui, await registry.invoke(id, args, { origin: 'command', ...(consent ? { consent } : {}) }));
}

function say(ui: PoCommandUi, r: PoResult): PoResult {
  ui.say(r.message, r.ok ? 'info' : 'warn');
  return r;
}

/** One chat tool per action. Tools are PO-mode only (`invokeGuarded` refuses them in Dev); the registry refuses a write in Dev again. */
export function poLmTools(getRegistry: () => PoActionRegistry | undefined, defs: readonly PoActionDef[] = PO_ACTIONS): LmToolDef[] {
  return defs.map((d): LmToolDef => ({
    name: toolNameOf(d.id),
    mode: 'po',
    costsModelCall: false,
    ...(d.kind === 'write' || d.consentWhen
      ? {
          needsConfirmation: (input: Record<string, unknown>) => d.kind === 'write' || d.consentWhen?.(input) === true,
          confirmation: (input: Record<string, unknown>) => {
            const r = getRegistry()?.confirmationFor(d.id, input);
            return { title: `${d.title}?`, message: r?.ok ? `J.O.B.S wants to ${lowerFirst(r.text)}. Allow?` : `J.O.B.S wants to ${lowerFirst(d.title)}. Allow?` };
          },
        }
      : {}),
    invocation: () => `J.O.B.S: ${d.title}`,
    async run(input) {
      const registry = getRegistry();
      if (!registry) return 'The PO actions are not ready in this window yet, so nothing was done.';
      let consent;
      const asks = d.kind === 'write' || d.consentWhen?.(input) === true;
      if (asks) {
        const ask = registry.confirmationFor(d.id, input);
        if (!ask.ok) return ask.message;
        consent = consentFor('tool-confirmation', ask.text); // VS Code showed exactly this text and the person pressed Allow
      }
      return (await registry.invoke(d.id, input, { origin: 'tool', ...(consent ? { consent } : {}) })).message;
    },
  }));
}

function lowerFirst(s: string): string {
  return s ? s[0]!.toLowerCase() + s.slice(1) : s;
}

/** What the panel hands the dispatcher: the action, its parameters, and (for a write) the text on the button the person clicked. */
export interface PanelAct {
  id: string;
  params?: unknown;
  /** The confirmation text the panel showed with the button. Required for a write: the click is the consent for exactly this text. */
  confirmedText?: string;
}

export type PanelActDispatcher = (act: PanelAct) => Promise<PoResult>;

/** (c) The panel's door (S1 wires its webview messages to this). A write without `confirmedText` is a refusal, not a guess. */
export function panelActDispatcher(registry: PoActionRegistry): PanelActDispatcher {
  return (act) => registry.invoke(act.id, act.params, { origin: 'panel', ...(act.confirmedText ? { consent: consentFor('panel-click', act.confirmedText) } : {}) });
}

export { commandIdOf, toolNameOf };
