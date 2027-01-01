// What VS Code itself knows about the chat sessions of this workspace: each session's title and whether it is archived. VS Code keeps it in
// the workspace's own state database (`<workspaceStorage>/<id>/state.vscdb`, key `agentSessions.model.cache`, VS Code 1.142); there is
// no API for it. J.O.B.S only READS it, read-only, to keep its chat links honest (a link whose session carries another item's title is a
// wrong link) and to put away ad-hoc work whose chat the person archived. Any failure (another layout, no `node:sqlite`) reads as "nothing
// known", and every rule here then falls back to what J.O.B.S did before. The rules are pure; the reader is a small port.

import type { ChatRecord } from './switch.js';
import { ADHOC_TITLE_RE } from './adhocNames.js';

export interface SessionInfo {
  /** `Uri.toString()` of the session (`agent-host-copilotcli:/<id>`, ...). */
  resource: string;
  /** The title VS Code shows for it (History, the Chat view). */
  label: string;
  archived: boolean;
  /** when VS Code created it (ms), when it says. */
  created?: number;
}

export const SESSIONS_KEY = 'agentSessions.model.cache';

/** The cache's JSON as sessions; anything unexpected is left out. */
export function parseSessions(json: string | undefined): SessionInfo[] {
  if (!json) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x): SessionInfo[] => {
    const o = x && typeof x === 'object' ? (x as Record<string, unknown>) : {};
    const created = Number((o.timing && typeof o.timing === 'object' ? (o.timing as Record<string, unknown>) : {}).created);
    return typeof o.resource === 'string' ? [{ resource: o.resource, label: typeof o.label === 'string' ? o.label : '', archived: o.archived === true, ...(Number.isFinite(created) && created > 0 ? { created } : {}) }] : [];
  });
}

/** Reads the sessions with `node:sqlite` (VS Code 1.142 runs Node 24). Undefined when it cannot: then nothing is known. */
export async function readSessions(dbPath: string): Promise<SessionInfo[] | undefined> {
  try {
    // `node:sqlite` through `getBuiltinModule` (Node 22.3+): no import for the bundler or the older type definitions to resolve.
    const get = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    const mod = get?.('node:sqlite') as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => { prepare(sql: string): { get(...a: unknown[]): unknown }; close(): void } } | undefined;
    if (!mod) return undefined;
    const db = new mod.DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('select value from ItemTable where key = ?').get(SESSIONS_KEY) as { value?: unknown } | undefined;
      const v = row?.value;
      return parseSessions(typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : undefined);
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** An item title J.O.B.S gives a chat it opened with an opener (`Review - KEY`, `Dev - KEY`, `PO - KEY`, `ITSM - INC0012345`, ..., `Scaffold Agent - <repo>` and `Scaffold Agent - <repo> - <action>`, the chats `Agentic Setup Wizard`, `Configure J.O.B.S` and `J.O.B.S Flow`): such a chat's own title starts with it. */
export function isOpenedTitle(title: string): boolean {
  return /^(Review|Dev|PO|Check|Docs|ITSM) - \S+$/.test(title) || /^Scaffold Agent - \S+( - \S.*)?$/.test(title) || title === 'Agentic Setup Wizard' || title === 'Configure J.O.B.S' || title === 'J.O.B.S Flow';
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Does what VS Code calls the session contradict the item title J.O.B.S has for it? Only for a title J.O.B.S opens with an opener (its first
 * line names the chat, so VS Code titles the session after it); ad-hoc names live in J.O.B.S only. An unknown session never contradicts.
 */
export function contradicts(title: string, session: SessionInfo | undefined): boolean {
  if (!session || !isOpenedTitle(title) || !session.label.trim()) return false;
  return !norm(session.label).startsWith(norm(title));
}

/**
 * The links to drop: one whose session VS Code titles as something else (it was filed under the wrong item); and, when one session is filed
 * under several items, all but the one its own title confirms (none confirmed: all but an ad-hoc name, which lives in J.O.B.S only).
 */
export function wrongLinks(records: readonly ChatRecord[], sessions: readonly SessionInfo[], isAdhoc: (title: string) => boolean = (t) => ADHOC_TITLE_RE.test(t)): { title: string; why: string }[] {
  const byUri = new Map(sessions.map((s) => [s.resource, s]));
  const groups = new Map<string, ChatRecord[]>();
  for (const r of records) groups.set(r.uri, [...(groups.get(r.uri) ?? []), r]);
  const out: { title: string; why: string }[] = [];
  for (const [uri, list] of groups) {
    const s = byUri.get(uri);
    const rest: ChatRecord[] = [];
    for (const r of list) {
      if (contradicts(r.title, s)) out.push({ title: r.title, why: `the chat is titled "${s!.label.slice(0, 60)}"` });
      else rest.push(r);
    }
    if (rest.length < 2) continue;
    const confirmed = rest.filter((r) => isOpenedTitle(r.title) && s && norm(s.label).startsWith(norm(r.title)));
    const keep = confirmed.length === 1 ? confirmed[0] : rest.find((r) => isAdhoc(r.title));
    for (const r of rest) if (r !== keep) out.push({ title: r.title, why: 'the same chat was filed under several items' });
  }
  return out;
}

/** The archived sessions, by resource. */
export function archivedUris(sessions: readonly SessionInfo[]): Set<string> {
  return new Set(sessions.filter((s) => s.archived).map((s) => s.resource));
}

/**
 */
export function archivedTitles(titles: readonly string[], sessions: readonly SessionInfo[]): Set<string> {
  const out = new Set<string>();
  for (const t of titles) {
    const mine = sessions.filter((s) => s.label === t);
    if (mine.length && mine.every((s) => s.archived)) out.add(t);
  }
  return out;
}

/** the newest session with this exact title created at or after `since` (a session with no creation time counts as newest). */
export function newestTitled(sessions: readonly SessionInfo[], title: string, since: number): SessionInfo | undefined {
  return sessions
    .filter((s) => s.label === title && (s.created === undefined || s.created >= since))
    .sort((a, b) => (b.created ?? Number.MAX_SAFE_INTEGER) - (a.created ?? Number.MAX_SAFE_INTEGER))[0];
}
