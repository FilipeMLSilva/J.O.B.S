// The agent new chats start in follows the J.O.B.S mode: J.O.B.S Dev in Dev mode, J.O.B.S PO in PO mode. `vscode`-free.
//
// The mechanism is VS Code's `chat.newSession.defaultMode` (VS Code 1.146 registers it: "The default mode for new chat sessions. When empty, the
// chat view's default mode is used."; it matches a custom agent by id or name). It is not on code.visualstudio.com, and a chatAgents contribution
// has no default flag, so J.O.B.S also opens each chat it starts in the agent of the mode explicitly (chats/agents.ts).
// J.O.B.S writes the user (Global) value only while it is empty or one of its own two agents: a person who chose another default keeps it.

import type { ExecMode } from '../wizard/types.js';
import { agentForMode, VISIBLE_AGENTS } from './agents.js';

export const DEFAULT_MODE_SETTING = 'chat.newSession.defaultMode';

/** The value to write for `mode`, or undefined to leave the setting as it is. `current` is the user (Global) value. */
export function defaultAgentWrite(current: unknown, mode: ExecMode | undefined): string | undefined {
  const want = agentForMode(mode);
  const cur = typeof current === 'string' ? current.trim() : current === undefined || current === null ? '' : undefined;
  if (cur === undefined || cur === want) return undefined;
  return cur === '' || VISIBLE_AGENTS.includes(cur) ? want : undefined;
}
