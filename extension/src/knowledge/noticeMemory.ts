// The per-repository memory of the "I notice" cards. Pure logic over a port, plus one fs adapter (atomic: the temp file, then a rename).
// `vscode`-free. The repository is keyed the way roster/map.ts keys it (the name in the roster, `owner/name`).
//

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Notice } from './notice.js';

export type NoticeAnswer = 'configured' | 'notNow' | 'never';
export const NOTICE_ANSWERS: readonly NoticeAnswer[] = ['configured', 'notNow', 'never'];

export interface NoticeRecord {
  answer: NoticeAnswer;
  fingerprint: string;
  at: string;
}

export interface NoticeMemoryFile {
  version: 1;
  /** repo key -> card id -> the last answer. */
  repos: Record<string, Record<string, NoticeRecord>>;
}

export interface NoticeMemoryPort {
  /** The stored text; undefined when there is none yet. */
  read(): string | undefined;
  write(text: string): void;
}

const isRecord = (v: unknown): v is NoticeRecord => !!v && typeof v === 'object' && NOTICE_ANSWERS.includes((v as NoticeRecord).answer) && typeof (v as NoticeRecord).fingerprint === 'string' && typeof (v as NoticeRecord).at === 'string';

/** Stored text to the memory; unusable text is an empty memory (the cards simply come back once). */
export function parseNoticeMemory(text: string | undefined): NoticeMemoryFile {
  const empty: NoticeMemoryFile = { version: 1, repos: {} };
  if (!text || text.trim() === '') return empty;
  try {
    const raw = JSON.parse(text) as { version?: unknown; repos?: unknown };
    if (raw.version !== 1 || !raw.repos || typeof raw.repos !== 'object' || Array.isArray(raw.repos)) return empty;
    const repos: NoticeMemoryFile['repos'] = {};
    for (const [repo, byId] of Object.entries(raw.repos as Record<string, unknown>)) {
      if (!byId || typeof byId !== 'object' || Array.isArray(byId)) continue;
      const kept = Object.fromEntries(Object.entries(byId as Record<string, unknown>).filter(([, r]) => isRecord(r))) as Record<string, NoticeRecord>;
      if (Object.keys(kept).length > 0) repos[repo] = kept;
    }
    return { version: 1, repos };
  } catch {
    return empty;
  }
}

export class NoticeMemory {
  constructor(
    private readonly port: NoticeMemoryPort,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private load(): NoticeMemoryFile {
    return parseNoticeMemory(this.port.read());
  }

  /** The last answer for one card of one repository. */
  recordOf(repo: string, id: string): NoticeRecord | undefined {
    return this.load().repos[repo]?.[id];
  }

  /** Remember an answer (read, change, write whole: the port writes atomically). */
  answer(repo: string, id: string, answer: NoticeAnswer, fingerprint: string): void {
    const file = this.load();
    file.repos[repo] = { ...(file.repos[repo] ?? {}), [id]: { answer, fingerprint, at: this.now() } };
    this.port.write(`${JSON.stringify(file, null, 2)}\n`);
  }

  /** The cards to show: never answered, or answered Not now / Configure now with a different fingerprint. Never stays hidden. */
  pending(repo: string, notices: readonly Notice[]): Notice[] {
    const mine = this.load().repos[repo] ?? {};
    return notices.filter((n) => {
      const r = mine[n.id];
      if (!r) return true;
      if (r.answer === 'never') return false;
      return r.fingerprint !== n.fingerprint;
    });
  }
}

/** The fs adapter: the memory lives in one JSON file (under the extension's global storage). Atomic: the text goes to a temp file, which is renamed over the real one. */
export function fsNoticeMemoryPort(file: string): NoticeMemoryPort {
  return {
    read: () => {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
    },
    write: (text) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, file);
    },
  };
}
