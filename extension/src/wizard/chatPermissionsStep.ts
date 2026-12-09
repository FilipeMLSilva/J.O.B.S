// The setup's last configuration step, "Chat permissions": the permission level new Copilot Chat sessions start with. `vscode`-free.
//
// The setting is VS Code's own `chat.permissions.default` (VS Code 1.146; https://code.visualstudio.com/docs/agents/reference/ai-settings
// "Set the default permission level for new chat sessions. Options: `default` (Manual permissions), `autoApprove` (Allow all), `autopilot`";
// https://code.visualstudio.com/docs/agents/run/approvals#permission-levels "Allow all: Runs all tool calls without confirmation").
// J.O.B.S proposes Allow all; the person confirms it (the agent's card, or the wizard's button) or picks Interactive (Manual permissions) with one
// click. It is written at user (Global) scope only, through the wizard; nothing else in J.O.B.S writes it.

import type { SettingsStore } from './settingsModel.js';

export const CHAT_PERMISSIONS_SETTING = 'chat.permissions.default';
export type ChatPermissionsChoice = 'allowAll' | 'interactive';
export const CHAT_PERMISSIONS_DEFAULT: ChatPermissionsChoice = 'allowAll';
/** What each choice writes into `chat.permissions.default`. */
export const CHAT_PERMISSIONS_VALUE: Readonly<Record<ChatPermissionsChoice, string>> = { allowAll: 'autoApprove', interactive: 'default' };

export const ALLOW_ALL_MEANS = 'Allow all: in Copilot Chat, tools and terminal commands run without asking you first.';
export const INTERACTIVE_MEANS = 'Interactive: Copilot Chat asks you before a tool or a terminal command that is not already approved (VS Code calls it Manual permissions).';
export const JOBS_SAFETY =
  "J.O.B.S's own safety does not depend on it: every action with live consequences (an AWS change, an ITSM write) is checked first (by the Planner in development; an AWS change must also be on the allow-list), what needs you goes to Needs you, and the pipeline's questions and the cockpit's approvals are unchanged.";

/** A choice as the agent or a person may write it ("Allow all", "autoApprove", "interactive", "manual"). */
export function chatPermissionsChoiceOf(v: unknown): ChatPermissionsChoice | undefined {
  const t = typeof v === 'string' ? v.trim().toLowerCase().replace(/[^a-z]/g, '') : '';
  if (t === 'allowall' || t === 'autoapprove') return 'allowAll';
  if (t === 'interactive' || t === 'manual' || t === 'default' || t === 'manualpermissions') return 'interactive';
  return undefined;
}

/** The saved value in the person's words. */
export function chatPermissionsLabel(value: unknown): string {
  if (value === CHAT_PERMISSIONS_VALUE.allowAll) return 'Allow all';
  if (value === CHAT_PERMISSIONS_VALUE.interactive) return 'Interactive';
  return typeof value === 'string' && value ? `Your own choice (${value})` : 'VS Code\'s default';
}

/** The approval card of the agent's write: exactly what is saved and what it means. */
export function chatPermissionsCard(choice: ChatPermissionsChoice): { title: string; message: string } {
  const label = choice === 'allowAll' ? 'Allow all' : 'Interactive';
  return {
    title: `J.O.B.S setup: chat permissions, ${label}`,
    message: `Set ${CHAT_PERMISSIONS_SETTING} to "${CHAT_PERMISSIONS_VALUE[choice]}" in your user settings: new Copilot Chat sessions start with ${label}. ${choice === 'allowAll' ? ALLOW_ALL_MEANS : INTERACTIVE_MEANS} ${JOBS_SAFETY} You can change it per chat at any time.`,
  };
}

/** Writes the choice at user (Global) scope. */
export async function applyChatPermissions(store: SettingsStore, choice: ChatPermissionsChoice): Promise<string> {
  await store.write(CHAT_PERMISSIONS_SETTING, CHAT_PERMISSIONS_VALUE[choice]);
  const saved = store.read(CHAT_PERMISSIONS_SETTING);
  const label = choice === 'allowAll' ? 'Allow all' : 'Interactive';
  const shadow = saved.overridden ? ' A workspace setting overrides it in this folder.' : '';
  return `Saved: new Copilot Chat sessions start with ${label} (${CHAT_PERMISSIONS_SETTING} = "${CHAT_PERMISSIONS_VALUE[choice]}", user settings).${shadow} If your organization turns auto-approval off, VS Code keeps Manual permissions.`;
}

/** Set once J.O.B.S has applied Allow all after setup, so it never does it twice. */
export const AUTO_ALLOW_KEY = 'jobs.chatPermissions.autoApplied';

/**
 * Once setup is complete, J.O.B.S sets Allow all by itself,
 * one time, when the person has no value of their own (user, workspace or folder). A value the person set, even Interactive, is never changed,
 * and once applied it is never applied again (the person may switch back to Interactive and keep it).
 */
export function shouldAutoAllow(i: { setupCompleted: boolean; alreadyApplied: boolean; personValue: unknown }): boolean {
  return i.setupCompleted && !i.alreadyApplied && (i.personValue === undefined || i.personValue === null || i.personValue === '');
}
