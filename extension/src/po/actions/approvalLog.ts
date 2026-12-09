// The write log of the PO actions' writer. It carries over what the pre-2.3 Create story path had (a LOGGED approval, then a logged outcome) into the
// one writer that survives: every write the writer performs is recorded BEFORE it is sent (who said yes, how, for which text, as a hash) and AFTER (what
// happened). Append-only JSON lines in the extension's storage. Never the text of a ticket or a comment, only a hash of the text the person saw. `vscode`-free.

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PoConsent } from './types.js';

export interface WriteLogEntry {
  at: number;
  /** The writer's op kind: createTicket, comment, labels, ... */
  op: string;
  key: string;
  event: 'approved' | 'written' | 'refused' | 'failed' | 'adopted';
  via?: PoConsent['via'];
  /** A hash of the confirmation text the person said yes to, never the text. */
  textHash?: string;
  detail?: string;
}

export interface WriteLog {
  record(entry: WriteLogEntry): Promise<void>;
}

/** A short stable hash of a text (not a security hash: it only ties a log line to the text shown). */
export function textHash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export const WRITE_LOG_FILE = 'po-write-log.jsonl';

export class FileWriteLog implements WriteLog {
  constructor(private readonly dir: string) {}

  async record(entry: WriteLogEntry): Promise<void> {
    const file = join(this.dir, WRITE_LOG_FILE);
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
  }
}
