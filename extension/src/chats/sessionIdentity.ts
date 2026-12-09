// "Add session id tracking, just in case, for later cloud agents." Sub-agent hand-off only works in LOCAL chats (VS Code's
// `runSubagent`; the Copilot harness uses its own `task` tool: https://code.visualstudio.com/docs/agents/run/subagents#_subagents-by-harness). So
// each J.O.B.S handoff chat's session identity is recorded on its handoff when J.O.B.S learns it: the session resource (`Uri.toString()` of
// `toolInvocationToken.sessionResource`, the same signal the chat switcher records by title), the session id (the token's own `sessionId` when
// the host gives one, else the resource's last path segment) and the harness the resource says it runs in. `vscode`-free.

import type { HandoffEntry } from '../context/types.js';
import { sessionUriOf } from './switch.js';

export type Harness = 'local' | 'copilot' | 'unknown';

export interface SessionIdentity {
  sessionResource: string;
  sessionId?: string;
  harness: Harness;
}

/**
 * The harness a session resource belongs to: `vscode-chat-session://local/<id>` is a Local chat; `agent-host-copilotcli:/<id>` (VS Code's agent
 * host, the Copilot harness) and `copilotcli:/<id>` are Copilot; anything else is unknown.
 */
export function harnessOf(resource: string): Harness {
  const r = resource.trim().toLowerCase();
  if (/^vscode-chat-session:\/\/local\//.test(r) || /^vscode-local-chat-session:/.test(r)) return 'local';
  if (/^agent-host-copilot[a-z0-9-]*:/.test(r) || /^copilotcli:/.test(r)) return 'copilot';
  return 'unknown';
}

/** The last path segment of a session resource (its id), when there is one. */
export function idOfResource(resource: string): string | undefined {
  const m = /^[a-z][a-z0-9+.-]*:(?:\/\/[^/]*)?\/+(?:.*\/)?([^/?#]+)\/?(?:[?#].*)?$/i.exec(resource.trim());
  if (!m) return undefined;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return m[1];
  }
}

export function identityOf(resource: string | undefined, sessionId?: unknown): SessionIdentity | undefined {
  if (!resource) return undefined;
  const id = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : idOfResource(resource);
  return { sessionResource: resource, ...(id ? { sessionId: id } : {}), harness: harnessOf(resource) };
}

/** From an opaque `toolInvocationToken` (or a participant request's): its `sessionResource`, and its `sessionId` when the host carries one. */
export function identityOfToken(token: unknown): SessionIdentity | undefined {
  const sid = (token as { sessionId?: unknown } | null | undefined)?.sessionId;
  return identityOf(sessionUriOf(token), sid);
}

type SessionFields = Pick<HandoffEntry, 'sessionResource' | 'sessionId' | 'harness'>;

/** Writes the identity onto a handoff. True when something changed. */
export function stampSession(h: SessionFields, s: SessionIdentity): boolean {
  if (h.sessionResource === s.sessionResource && h.sessionId === s.sessionId && h.harness === s.harness) return false;
  h.sessionResource = s.sessionResource;
  if (s.sessionId) h.sessionId = s.sessionId;
  else delete h.sessionId;
  h.harness = s.harness;
  return true;
}

/** The handoff store, the part used (context/store.ts `MasterStore`). */
export interface HandoffStorePort {
  get(): { handoffs: HandoffEntry[] };
  update(fn: (s: { handoffs: HandoffEntry[] }) => void): void;
}

/** Records the session of a handoff's own chat on the handoff (saved only when it changed). True when it changed. */
export function recordHandoffSession(store: HandoffStorePort, id: string, s: SessionIdentity | undefined): boolean {
  if (!s) return false;
  const h = store.get().handoffs.find((x) => x.id === id);
  if (!h || !stampSession({ ...h }, s)) return false;
  store.update((st) => {
    const x = st.handoffs.find((y) => y.id === id);
    if (x) stampSession(x, s);
  });
  return true;
}

/** The line `jobsHandoffContext` gives about the chat's session; empty when none is recorded. */
export function sessionLine(h: SessionFields): string {
  if (!h.sessionResource) return '';
  const harness = h.harness ?? harnessOf(h.sessionResource);
  const note = harness === 'local' ? 'sub-agent hand-off works here' : harness === 'copilot' ? 'a Copilot (agent host) session: J.O.B.S sub-agent hand-off needs a Local chat' : 'the harness is not known';
  return `Chat session (J.O.B.S's own record): harness ${harness}${h.sessionId ? `, session id ${h.sessionId}` : ''}, resource ${h.sessionResource}; ${note}.`;
}

/** Which session to use for a chat: the handoff's, unless the title's own record names another one (the newer link: a handoff's session is
 * stamped only from the chat recorded under its title). */
export function preferSession(session: string | undefined, record: string | undefined): string | undefined {
  return session && record && session !== record ? record : (session ?? record);
}

/** The session recorded for the newest handoff whose chat has this title (`chatTitle(role, ticket)`), if any. */
export function sessionForTitle(handoffs: readonly HandoffEntry[], title: string, titleOf: (h: HandoffEntry) => string): string | undefined {
  return handoffs
    .filter((h) => h.sessionResource && titleOf(h) === title)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]?.sessionResource;
}
