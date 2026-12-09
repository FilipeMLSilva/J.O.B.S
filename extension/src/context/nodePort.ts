// The master state and the handoff transcripts on disk, in J.O.B.S storage (`<storage>/context/`). The writes go through the
// resilience helpers: a refused write is retried (and reported), an unreadable file is moved aside, never overwritten. `vscode`-free.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { quarantine, retryFsSync, writeFileSyncResilient } from '../resilience/storage.js';
import type { StatePort } from './store.js';

export function contextDir(storagePath: string): string {
  return path.join(storagePath, 'context');
}

export function masterFile(storagePath: string): string {
  return path.join(contextDir(storagePath), 'master.json');
}

/** The state file of one item's chat (stage U4): `<storage>/context/items/<slug>.json`. */
export function itemFile(storagePath: string, itemKey: string): string {
  return path.join(contextDir(storagePath), 'items', `${itemKey.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 80)}.json`);
}

export function nodeStatePort(storagePath: string, itemKey?: string): StatePort {
  const file = itemKey ? itemFile(storagePath, itemKey) : masterFile(storagePath);
  return {
    read() {
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
    },
    write(text) {
      retryFsSync('master state folder', () => fs.mkdirSync(path.dirname(file), { recursive: true }));
      writeFileSyncResilient('master state', file, text);
    },
    quarantine(reason) {
      quarantine('master state', file, reason);
    },
  };
}

/** Where a handoff's full transcript lives: `<storage>/context/handoffs/<id>.md`, appended to as the handoff goes on. */
export function nodeTranscripts(storagePath: string): { path(id: string): string; append(id: string, text: string): void; tail(id: string, maxChars: number): string } {
  const dir = path.join(contextDir(storagePath), 'handoffs');
  const file = (id: string): string => path.join(dir, `${id.replace(/[^A-Za-z0-9_.-]/g, '_')}.md`);
  return {
    path: file,
    append(id, text) {
      const target = file(id);
      retryFsSync('handoff transcript folder', () => fs.mkdirSync(dir, { recursive: true }));
      retryFsSync('handoff transcript', () => fs.appendFileSync(target, text, 'utf8'));
    },
    tail(id, maxChars) {
      if (maxChars <= 0) return '';
      try {
        const text = fs.readFileSync(file(id), 'utf8');
        return text.length > maxChars ? `[earlier part left out]
${text.slice(text.length - maxChars)}` : text;
      } catch {
        return '';
      }
    },
  };
}
