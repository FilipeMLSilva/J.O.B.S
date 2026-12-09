//

import * as path from 'node:path';

export interface RepoCandidate {
  /** The checkout's folder (absolute). */
  dir: string;
  /** `git rev-parse --abbrev-ref HEAD`; `HEAD` when detached, empty when unreadable. */
  branch: string;
  /** Lines of `git status --porcelain`. */
  changes: number;
  /** Files the ad-hoc chat edited in this checkout. */
  edits: number;
}

const DEFAULT_BRANCHES: ReadonlySet<string> = new Set(['main', 'master', 'develop', 'development', 'trunk', 'HEAD', '']);

/** A checkout with work in it: uncommitted changes, or on a branch of its own. */
export const hasWork = (c: RepoCandidate): boolean => c.changes > 0 || !DEFAULT_BRANCHES.has(c.branch);

/** How many of `files` are inside each checkout (the deepest checkout wins, for a checkout nested in another). */
export function countEdits(dirs: readonly string[], files: readonly string[]): Map<string, number> {
  const out = new Map<string, number>(dirs.map((d) => [d, 0]));
  const byDepth = [...dirs].sort((a, b) => b.length - a.length);
  for (const f of new Set(files)) {
    const home = byDepth.find((d) => f === d || f.startsWith(d.endsWith(path.sep) ? d : d + path.sep));
    if (home) out.set(home, (out.get(home) ?? 0) + 1);
  }
  return out;
}

export type WorkRepoChoice = { dir: string; why?: string } | { ask: RepoCandidate[]; why: string } | { none: string };

/**
 * One checkout the chat edited: that one, said once. Several: the person picks among them (most edits first). The chat edited nothing that
 * is known: the only checkout there is, or the person picks (checkouts with work first; with none, all of them).
 */
export function chooseWorkRepo(candidates: readonly RepoCandidate[]): WorkRepoChoice {
  if (candidates.length === 0) {
    return { none: 'J.O.B.S found no git repository in this workspace, so nothing was started. Open the repository folder (or a folder that holds it) and try again.' };
  }
  const edited = candidates.filter((c) => c.edits > 0).sort((a, b) => b.edits - a.edits);
  if (edited.length === 1) {
    const c = edited[0]!;
    return { dir: c.dir, why: `Working in ${path.basename(c.dir)}: the chat edited ${c.edits} file${c.edits === 1 ? '' : 's'} there.` };
  }
  if (edited.length > 1) return { ask: edited, why: 'The chat edited files in several repositories. Which one does this work belong to?' };
  if (candidates.length === 1) return { dir: candidates[0]!.dir };
  const working = candidates.filter(hasWork).sort((a, b) => b.changes - a.changes || a.dir.localeCompare(b.dir));
  return working.length > 0
    ? { ask: working, why: 'Which repository is this work in? These have uncommitted changes or a branch of their own.' }
    : { ask: [...candidates].sort((a, b) => a.dir.localeCompare(b.dir)), why: 'Which repository is this work in?' };
}

/** `agent-host-copilotcli:/<id>` (or any `scheme:/<id>`) -> `<id>`, when it is a plain session id. */
export function sessionIdOf(uri: string | undefined): string | undefined {
  const m = /^[a-z][a-z0-9+.-]*:\/+([A-Za-z0-9-]{8,})\/?$/i.exec(uri ?? '');
  return m?.[1];
}

/** One line for the picker: branch, uncommitted changes, the chat's edits. */
export function describeCandidate(c: RepoCandidate): string {
  const parts = [c.branch && c.branch !== 'HEAD' ? c.branch : c.branch === 'HEAD' ? 'detached HEAD' : 'branch unknown'];
  if (c.changes > 0) parts.push(`${c.changes} uncommitted`);
  if (c.edits > 0) parts.push(`${c.edits} edited in this chat`);
  return parts.join(' · ');
}

/**
 * The files a chat session edited, from VS Code's own record of the session (`<user data>/agentSessionData/<id>/session.db`, table
 * `file_edits`, VS Code 1.142; no API for it). Read-only, with `node:sqlite`. Any failure (another layout, no `node:sqlite`) is "none known".
 */
export async function readChatEdits(dbPath: string): Promise<string[]> {
  try {
    const get = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    const mod = get?.('node:sqlite') as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => { prepare(sql: string): { all(...a: unknown[]): unknown[] }; close(): void } } | undefined;
    if (!mod) return [];
    const db = new mod.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('select distinct file_path from file_edits').all() as { file_path?: unknown }[];
      return rows.flatMap((r) => (typeof r.file_path === 'string' && path.isAbsolute(r.file_path) ? [r.file_path] : []));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/**
 */
export async function readChatSdkSession(dbPath: string): Promise<string | undefined> {
  try {
    const get = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    const mod = get?.('node:sqlite') as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => { prepare(sql: string): { all(...a: unknown[]): unknown[] }; close(): void } } | undefined;
    if (!mod) return undefined;
    const db = new mod.DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare("select value from session_metadata where key = 'defaultChatProviderData'").all() as { value?: unknown }[];
      return sdkSessionIdOf(rows[0]?.value);
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** The `sdkSessionId` of the metadata value, when it is a plain id (it becomes a folder name). */
export function sdkSessionIdOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const id = (JSON.parse(value) as { sdkSessionId?: unknown }).sdkSessionId;
    return typeof id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Blocks the editor adds to a message (reminders, the date, tagged files): not the person's words. */
const ADDED_BLOCK = /<(reminder|system_reminder|system-reminder|current_datetime|tagged_files|attachments)>[\s\S]*?<\/\1>/g;

/** The person's own messages, in order, from lines of a Copilot session's `events.jsonl` (`user.message`, its `content` as typed). */
export function personMessages(lines: Iterable<string>): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (!line.includes('"user.message"')) continue;
    try {
      const e = JSON.parse(line) as { type?: unknown; data?: { content?: unknown } };
      const text = e.type === 'user.message' && typeof e.data?.content === 'string' ? e.data.content.replace(ADDED_BLOCK, '').trim() : '';
      if (text) out.push(text);
    } catch {
      // A torn line (the session is being written): skipped.
    }
  }
  return out;
}
