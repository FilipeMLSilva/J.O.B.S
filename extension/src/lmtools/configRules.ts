// The write rule of the J.O.B.S Configuration agent, ENFORCED IN CODE (never in the prompt). `vscode`-free.
//
// Replaces the 12-key list: the agent may write ANY `jobs.*` setting of the installed J.O.B.S, each one through the approval card and the Settings
// page's own validation (`applyEdit`). Three kinds of key are held back:
//   secret    a token, password or secret: only VS Code's password box (`jobsSetupSecret`) ever takes one
//   floor     a value that would loosen one of the hardline floor items (hardlines/registry.ts FLOOR_IDS): never
//   autonomy  a switch that lets J.O.B.S act without asking: only when the person explicitly asked for it (`explicitAsk` true and `personsWords`
//             quoting the ask); the card then carries the setting's own "Risk, and you are accountable" text (decision a, 2026-11-16)

import { FLOOR_IDS } from '../hardlines/registry.js';
import { agentsScreenGroup, groupFor, screenOf } from '../wizard/settingsModel.js';

/** Keys that hold a credential. `jobs.servicenow.userToken` (which token is SENT: access or id), `tokenUrl` and `tokenAuth` are ordinary settings. */
export function isSecretKey(key: string): boolean {
  if (/^jobs\.secrets?\./i.test(key)) return true;
  const last = key.split('.').pop() ?? '';
  return /^(token|password|passwd|secret|clientSecret|apiKey|accessToken|pat)$/i.test(last);
}

const AUTONOMY_KEYS: ReadonlySet<string> = new Set(['jobs.itsm.autonomous', 'jobs.adhoc.autoConfirmTicket', 'jobs.jira.autoTransitions', 'jobs.localDecisions.enabled', 'jobs.dev.allowPushAndPrWithoutAsking']);

/** An autonomy switch: the seven `jobs.autonomous.skip.*`, PO mode's `jobs.po.autonomy.*`, ITSM's, and everything on the Agents screen's Autonomy section. */
export function isAutonomyKey(key: string): boolean {
  return key.startsWith('jobs.autonomous.skip.') || key.startsWith('jobs.po.autonomy.') || AUTONOMY_KEYS.has(key) || agentsScreenGroup(key) === 'pipeline';
}

/** True when `value` turns the switch ON (anything but false, null, 0, "" or "false" or "off"). Turning one off is always allowed. */
export function turnsOn(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === '') return false;
  if (typeof value === 'string' && /^(false|off|no|0)$/i.test(value.trim())) return false;
  return true;
}

/** A value that would loosen a floor item: a floor id in a list a person can use to relax rules (`jobs.rules.warn`), or any value that names one. */
export function touchesFloor(key: string, value: unknown): string | undefined {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  const hit = FLOOR_IDS.find((id) => text.includes(id));
  if (hit && (key === 'jobs.rules.warn' || /^jobs\.rules\./.test(key))) return hit;
  return undefined;
}

export type WriteVerdict =
  | { ok: true; autonomy: boolean }
  | { ok: false; reason: string };

export interface WriteAsk {
  /** The person asked for this switch in their own words. */
  explicitAsk?: unknown;
  /** Their words, quoted. */
  personsWords?: unknown;
}

/**
 * The rule: may the agent write `key` = `value`? `known` says whether the installed manifest has the key (the caller decides what "known" means:
 * the installed defs, or this build's own list when no defs are loaded). A refusal's reason is plain words for the chat.
 */
export function writeVerdict(key: string, value: unknown, known: boolean, ask: WriteAsk = {}): WriteVerdict {
  if (!key.startsWith('jobs.') || key !== key.trim() || !known) return { ok: false, reason: `${key || 'This setting'} is not a setting the J.O.B.S Configuration agent may change.` };
  if (isSecretKey(key)) return { ok: false, reason: `${key} holds a secret. Secrets are entered only with jobsSetupSecret (VS Code's password box).` };
  const floor = touchesFloor(key, value);
  if (floor) return { ok: false, reason: `"${floor}" is a floor item of the hardlines: nothing loosens it, not a setting and not a chat.` };
  if (isAutonomyKey(key) && turnsOn(value)) {
    const words = typeof ask.personsWords === 'string' ? ask.personsWords.trim() : '';
    if (ask.explicitAsk !== true || words === '') return { ok: false, reason: `${key} is an autonomy switch. It is changed only when the person explicitly asks for it: pass explicitAsk true and personsWords (their own words). Never suggest one.` };
    return { ok: true, autonomy: true };
  }
  return { ok: true, autonomy: false };
}

/** The screen and section id a setting is drawn on, for the catalogue and the verify read-back (Mechanism has one section, "advanced"). */
export function placeOf(key: string): { screen: 'settings' | 'agents' | 'mechanism'; section: string } {
  const screen = screenOf(key);
  return { screen, section: screen === 'agents' ? (agentsScreenGroup(key) ?? 'agents') : screen === 'settings' ? groupFor(key) : 'advanced' };
}
