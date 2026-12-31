//

import * as fs from 'node:fs';
import * as path from 'node:path';

/** The ids this extension replaces, newest first: `previous-publisher.jobs`, then `undefined_publisher.jobs` (no `publisher` in package.json before 2.1.0). */
export const PREVIOUS_EXTENSION_IDS: readonly string[] = ['previous-publisher.jobs', 'undefined_publisher.jobs'];

/** The ones of `ids` that are installed, in order (a port over `vscode.extensions.getExtension`, so this file stays `vscode`-free). */
export function installedPrevious(isInstalled: (id: string) => boolean, ids: readonly string[] = PREVIOUS_EXTENSION_IDS): string[] {
  return ids.filter((id) => isInstalled(id));
}

/** The id of the notice record the cockpit shows while the old install is still there. */
export const OLD_INSTALL_NOTICE_ID = 'handover:old-install';

export type HandoverResult =
  | { kind: 'copied'; from: string; fromId: string; files: number }
  | { kind: 'none' } // no old folder (a fresh machine), or it is empty
  | { kind: 'kept-own' } // this install already has state: nothing is touched
  | { kind: 'same' } // this IS the oldest id (a build without a publisher): nothing older to copy
  | { kind: 'failed'; error: string };

/** Files a start of J.O.B.S writes before it holds anything of the person's: a storage with only these is still a new one. */
const START_RECORDS: ReadonlySet<string> = new Set(['startup.jsonl']);

function entries(dir: string): string[] | undefined {
  try {
    return fs.readdirSync(dir);
  } catch {
    return undefined;
  }
}

function countFiles(dir: string): number {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? countFiles(path.join(dir, e.name)) : 1;
  return n;
}

/**
 * Copies the first previous install's folder (`<parent>/<id>`, ids in order) into `ownDir` when `ownDir` holds nothing. The copy is made beside the target and
 * renamed into place, so a failure half way never leaves a half-filled global storage that the next activation would mistake for the real one.
 * When this install is itself one of the ids, only the ids after it in the list are older than it.
 */
export function handOverStorage(ownDir: string, previous: string | readonly string[] = PREVIOUS_EXTENSION_IDS, copy: (from: string, to: string) => void = (a, b) => fs.cpSync(a, b, { recursive: true, errorOnExist: true, force: false })): HandoverResult {
  const ids = typeof previous === 'string' ? [previous] : previous;
  const own0 = path.basename(ownDir).toLowerCase();
  const at = ids.findIndex((id) => id.toLowerCase() === own0);
  const older = at < 0 ? ids : ids.slice(at + 1);
  if (older.length === 0) return at >= 0 ? { kind: 'same' } : { kind: 'none' };
  const fromId = older.find((id) => (entries(path.join(path.dirname(ownDir), id))?.length ?? 0) > 0);
  if (fromId === undefined) return { kind: 'none' };
  const old = path.join(path.dirname(ownDir), fromId);
  // Anything at the own path that is not an empty folder (a file, a non-empty folder) is existing state: left alone.
  if (fs.existsSync(ownDir) && !fs.statSync(ownDir).isDirectory()) return { kind: 'kept-own' };
  const own = entries(ownDir);
  if (own?.some((f) => !START_RECORDS.has(f))) return { kind: 'kept-own' };
  const partial = `${ownDir}.handover-partial`;
  try {
    fs.rmSync(partial, { recursive: true, force: true }); // a leftover of an interrupted copy: a folder this function made
    copy(old, partial);
    for (const f of own ?? []) fs.rmSync(path.join(ownDir, f)); // start records only (checked above); the copy has made it whole
    if (own) fs.rmdirSync(ownDir); // empty now, so a plain rmdir: it cannot remove anything
    fs.renameSync(partial, ownDir);
    return { kind: 'copied', from: old, fromId, files: countFiles(ownDir) };
  } catch (err) {
    try {
      fs.rmSync(partial, { recursive: true, force: true });
    } catch {
      // the partial folder is ours and harmless
    }
    return { kind: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}

/** What the person is told, once, after a copy. */
export function handoverMessage(r: HandoverResult): string | undefined {
  if (r.kind === 'copied') {
    return `J.O.B.S is now published as filipemlsilva.jobs. Your data from the previous install, ${r.fromId} (${r.files} files), was copied over; the old folder stays as the backup. Sign-ins cannot be copied: the Setup Wizard picks them up again.`;
  }
  if (r.kind === 'failed') return `J.O.B.S could not copy the data of the previous install (${r.error}). Nothing was changed; the old folder is untouched.`;
  return undefined;
}

/** The text of the Needs-you question while an old install is still installed. */
export function oldInstallQuestion(ids: readonly string[]): string {
  const names = ids.join(', ');
  return `The previous J.O.B.S (${names}) is still installed beside this one. Two copies answer the same commands. Uninstall the old one? Its data was copied here and its folder stays as a backup.`;
}
/** Raises the question when the old extension is installed (a ledger port, so this stays `vscode`-free); clears it when it is gone. Idempotent. */
export function syncOldInstallNotice(installedIds: readonly string[], ledger: { raiseNotice(id: string, gate: string, title: string, text: string): unknown; clearNotice(id: string): boolean }, gate: string): 'raised' | 'cleared' | 'none' {
  if (installedIds.length > 0) {
    ledger.raiseNotice(OLD_INSTALL_NOTICE_ID, gate, 'The old J.O.B.S install', oldInstallQuestion(installedIds));
    return 'raised';
  }
  return ledger.clearNotice(OLD_INSTALL_NOTICE_ID) ? 'cleared' : 'none';
}
