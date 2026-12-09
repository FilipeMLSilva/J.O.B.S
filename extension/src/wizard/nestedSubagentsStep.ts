// "A sub-agent can't hand off again unless turned on in VS Code: make it part of setup and a requirement." The setup step
// "Nested sub-agents" and its Verify row. `vscode`-free.
//
// The setting is VS Code's own `chat.subagents.allowInvocationsFromSubagents` (VS Code 1.146, default `false`):
//   https://code.visualstudio.com/docs/agents/reference/ai-settings "Enable subagents to invoke other subagents, up to a maximum nesting depth of five."
//   https://code.visualstudio.com/docs/agents/run/subagents#_nested-subagents "Local subagents cannot invoke further subagents by default. For a
//   workflow that delegates work recursively, enable chat.subagents.allowInvocationsFromSubagents (`false` by default)."
// J.O.B.S needs it: J.O.B.S Dev hands planning to the J.O.B.S Planner, which asks the J.O.B.S Researcher. It is REQUIRED (no skip): it is written as `true` at user (Global) scope, through the wizard only
// (its button, or the Setup agent's card), and Verify fails while it is off.

import type { SettingsStore } from './settingsModel.js';
import type { ProofResult } from './types.js';

export const NESTED_SUBAGENTS_SETTING = 'chat.subagents.allowInvocationsFromSubagents';
export const NESTED_SUBAGENTS_LABEL = 'Nested sub-agents';

export const NESTED_SUBAGENTS_WHY =
  'J.O.B.S sub-agents hand work on to other sub-agents: J.O.B.S Dev asks the J.O.B.S Planner, which asks the J.O.B.S Researcher. VS Code stops that second hand-off unless nested sub-agents are allowed (chat.subagents.allowInvocationsFromSubagents, off by default). J.O.B.S requires it.';

/** Whether it is on where J.O.B.S runs (the value in effect, a workspace setting included). */
export function nestedSubagentsOn(read: (key: string) => { value: unknown }): boolean {
  return read(NESTED_SUBAGENTS_SETTING).value === true;
}

/** The approval card of the agent's write. */
export function nestedSubagentsCard(): { title: string; message: string } {
  return { title: `J.O.B.S setup: ${NESTED_SUBAGENTS_LABEL.toLowerCase()} (required)`, message: `Set ${NESTED_SUBAGENTS_SETTING} to true in your user settings. ${NESTED_SUBAGENTS_WHY}` };
}

/** A value the agent may write: only true (J.O.B.S never turns it off). */
export function nestedSubagentsValueOk(v: unknown): boolean {
  return v === true || (typeof v === 'string' && /^\s*(true|on|yes)\s*$/i.test(v));
}

/** Writes `true` at user (Global) scope and says what is now in effect. */
export async function applyNestedSubagents(store: SettingsStore): Promise<string> {
  await store.write(NESTED_SUBAGENTS_SETTING, true);
  const saved = store.read(NESTED_SUBAGENTS_SETTING);
  if (saved.value !== true) return `Saved ${NESTED_SUBAGENTS_SETTING} = true in your user settings, but it is still off here: ${saved.overridden ? 'a workspace setting turns it off in this folder; remove that one' : 'your organization may manage it'}.`;
  return `Saved: nested sub-agents are on (${NESTED_SUBAGENTS_SETTING} = true, user settings).`;
}

/** Verify's row: fails while it is off. */
export function proveNestedSubagents(store: SettingsStore): ProofResult {
  const r = store.read(NESTED_SUBAGENTS_SETTING);
  const base = { stepId: 'verify', proofId: 'nested-subagents', label: NESTED_SUBAGENTS_LABEL } as const;
  if (r.value === true) return { ...base, ok: true, detail: `on (${NESTED_SUBAGENTS_SETTING})` };
  const why = r.overridden ? 'a workspace setting turns it off here' : r.userSet ? 'it is off in your user settings' : 'it is off (VS Code\'s default)';
  return { ...base, ok: false, detail: `required, but ${why}: J.O.B.S sub-agents cannot hand work on (Dev to Planner to Researcher). Turn it on (${NESTED_SUBAGENTS_SETTING} = true)` };
}
