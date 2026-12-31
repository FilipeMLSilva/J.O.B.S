// The two small ITSM stores on disk. A file that cannot be understood is moved aside before anything is written over it,
// and a write goes to a temp file first, so a crash mid-write leaves the old content. Free of `vscode`.

import fs from 'node:fs';
import path from 'node:path';
import { quarantine } from '../resilience/storage.js';

export function readJsonStore<T>(what: string, file: string): Record<string, T> {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return {}; // nothing recorded yet
  }
  try {
    const raw = JSON.parse(text) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, T>;
    quarantine(what, file, 'not the map J.O.B.S writes');
  } catch {
    quarantine(what, file, 'not valid JSON');
  }
  return {};
}

export function writeJsonStore(what: string, file: string, all: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(all));
    fs.renameSync(tmp, file);
  } catch (err) {
    console.log(`[jobs-itsm] ${what} could not be saved: ${err instanceof Error ? err.message : String(err)}`);
  }
}
