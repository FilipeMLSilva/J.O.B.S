// Step 3 — Global Copilot instructions (the design notes A5, "new step").
// There is no CLAUDE.md at work, so this rebuilds the always-loaded
// behaviour from Copilot's own config surfaces: a user-scope
// `jobs.instructions.md` with `applyTo: "**"`, written into the location
// `chat.instructionsFilesLocations` (or VS Code's own default) names —
// probed at run time, never assumed, since Copilot renames these often.
//
// The hard rule this file exists to enforce: **adopt, don't overwrite**.
// An existing file's content outside JOBS's own managed block is preserved
// byte-for-byte; nothing is written without an explicit approval; a diff is
// always produced so the caller can show what would change before asking.

import * as path from 'node:path';
import type { FsPort, InstructionsConfigPort } from './ports.js';
import type { DiffResult } from './types.js';

export const INSTRUCTIONS_FILENAME = 'jobs.instructions.md';

/** The one function that names the instructions file. The preview, the write, the scan and the verify all
 * call it, so they can never disagree about where the file is. */
export function instructionsFilePathFor(dir: string): string {
  return path.join(dir, INSTRUCTIONS_FILENAME);
}

/** Where VS Code keeps the user-scope prompt and instructions files for the profile an extension runs in.
 * An extension's global storage is `<User or profile dir>/globalStorage/<publisher.name>`, so two levels up is
 * the profile's own folder, and `prompts` sits in it:
 *   VS Code Stable   Windows %APPDATA%/Code/User/prompts, macOS ~/Library/Application Support/Code/User/prompts, Linux ~/.config/Code/User/prompts
 *   VS Code Insiders the same under "Code - Insiders"
 *   a custom profile <User>/profiles/<id>/prompts
 * Deriving it from the running host's own storage path means the flavour and profile are never guessed. VS Code
 * always reads this folder for user-scope instructions; no setting has to list it. */
export function userPromptsDirFor(globalStorageDir: string): string {
  return path.join(globalStorageDir, '..', '..', 'prompts');
}

function isAbsoluteDir(dir: string): boolean {
  return path.posix.isAbsolute(dir) || path.win32.isAbsolute(dir);
}

/** `~` and `${userHome}` in a configured folder, expanded; anything else is returned as written. */
export function expandConfiguredDir(dir: string, home: string | undefined): string {
  if (!home) return dir;
  if (dir === '~') return home;
  if (dir.startsWith('~/') || dir.startsWith('~\\')) return path.join(home, dir.slice(2));
  return dir.replace(/\$\{userHome\}/g, home);
}

/** Two folder paths that name the same place (case-insensitive on Windows-style paths, separators ignored). */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const n = path.normalize(p).replace(/[\\/]+$/, '');
    return /^[a-zA-Z]:|^\\\\/.test(n) ? n.toLowerCase() : n;
  };
  return norm(a) === norm(b);
}

const BLOCK_START = '<!-- jobs:start — managed by J.O.B.S, edit above this line freely -->';
const BLOCK_END = '<!-- jobs:end -->';

export interface InstructionsSeed {
  /** The user's own standing preferences, editable right in the wizard
   * step per the build plan's "Seed content" bullet. */
  userPreferences: string;
}

/** F3: points plain Copilot chat at the read-only session tool, so J.O.B.S work carries over from @jobs. */
export const SESSION_LINE = 'Whenever the user refers to J.O.B.S work, a ticket J.O.B.S is handling, or something they just did with @jobs, call the jobsSessionContext tool first and use its answer.';

/** The J.O.B.S hardlines that always ship in the managed block, regardless
 * of what the user edits above it: Copilot only, approval-gated writes,
 * mode respected. */
const HARDLINES = [
  'Copilot only. Ask before posting or writing anywhere.',
  'Respect the current mode (Dev / PO).',
  SESSION_LINE,
].join('\n');

/** Build the content JOBS proposes to own (the managed block only — callers
 * combine this with whatever precedes it via `mergeWithExisting`). */
export function buildManagedBlock(seed: InstructionsSeed): string {
  const body = [HARDLINES, seed.userPreferences.trim()].filter((s) => s.length > 0).join('\n\n');
  return [
    BLOCK_START,
    '---',
    `applyTo: "**"`,
    '---',
    body,
    BLOCK_END,
  ].join('\n');
}

/** Where the user-scope instructions file is written: ALWAYS the running profile's own prompts folder.
 * Why not a folder named by `chat.instructionsFilesLocations`: on a work Mac the setting listed
 * `~/.copilot/instructions`, the old probe picked it (as the first enabled absolute entry), and the verify then
 * compared the unexpanded `~` text against the expanded path and reported "not an active entry". The profile's
 * prompts folder needs no setting at all, so it can never be "not loaded". Entries the setting lists are still
 * reported (skippedRelative) but never chosen. `~/.copilot/instructions` is not written: GitHub's docs describe it
 * as a user-level Agent Host folder, but nothing there says the Copilot CLI reads a `jobs.instructions.md` from it.
 * https://code.visualstudio.com/docs/copilot/customization/custom-instructions */
export async function probeInstructionsLocation(
  config: InstructionsConfigPort,
): Promise<{ dir: string; source: 'setting' | 'default'; ambiguous: boolean; skippedRelative: string[] }> {
  const locations = await config.getInstructionsFilesLocations();
  const home = config.homeDir?.();
  const skippedRelative = Object.entries(locations ?? {})
    .filter(([, on]) => on)
    .map(([dir]) => dir)
    .filter((d) => !isAbsoluteDir(expandConfiguredDir(d, home)));
  const dir = await config.getDefaultPromptsDir();
  return { dir, source: 'default', ambiguous: false, skippedRelative };
}

/** Is `dir` a folder Copilot really loads user instructions from: the profile's prompts folder (always read), or a
 * folder an ENABLED `chat.instructionsFilesLocations` entry names (`~` and `${userHome}` expanded; a disabled
 * entry does not count). */
export async function isEffectiveInstructionsDir(config: InstructionsConfigPort, dir: string): Promise<boolean> {
  try {
    if (samePath(await config.getDefaultPromptsDir(), dir)) return true;
  } catch {
    /* fall through to the setting */
  }
  const home = config.homeDir?.();
  const locations = (await config.getInstructionsFilesLocations()) ?? {};
  return Object.entries(locations).some(([listed, on]) => on === true && samePath(expandConfiguredDir(listed, home), dir));
}

function splitExisting(existing: string): { before: string; hasManagedBlock: boolean } {
  const startIdx = existing.indexOf(BLOCK_START);
  const endIdx = existing.indexOf(BLOCK_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return { before: existing, hasManagedBlock: false };
  }
  const before = existing.slice(0, startIdx).replace(/\n+$/, '');
  const after = existing.slice(endIdx + BLOCK_END.length).replace(/^\n+/, '');
  // Content after our own block (if any) is rare in practice but must not
  // be dropped — fold it back onto `before` so nothing is lost when we
  // rebuild below.
  const combined = [before, after].filter((s) => s.length > 0).join('\n\n');
  return { before: combined, hasManagedBlock: true };
}

/** Compose the final file content: whatever precedes JOBS's managed block
 * (preserved verbatim, whether that's a prior JOBS block's surroundings or
 * an entirely different pre-existing instructions file) plus the freshly
 * built managed block. */
export function composeFinalContent(existing: string | undefined, managedBlock: string): string {
  if (existing === undefined || existing.trim().length === 0) {
    return managedBlock + '\n';
  }
  const { before } = splitExisting(existing);
  if (before.length === 0) {
    return managedBlock + '\n';
  }
  return `${before}\n\n${managedBlock}\n`;
}

/** Minimal line-based diff — sufficient for a wizard "here's what changes"
 * view, not a general-purpose diff algorithm. Every removed line is a line
 * present in `before` but not present at the same or a later point in
 * `after`; this is a naive LCS-free diff, good enough for short files with
 * one changed block. */
export function diffLines(before: string, after: string): string[] {
  const beforeLines = before.length > 0 ? before.split('\n') : [];
  const afterLines = after.length > 0 ? after.split('\n') : [];
  if (before === after) {
    return [];
  }
  const lines: string[] = [];
  const beforeSet = new Set(beforeLines);
  const afterSet = new Set(afterLines);
  for (const line of beforeLines) {
    if (!afterSet.has(line)) {
      lines.push(`- ${line}`);
    }
  }
  for (const line of afterLines) {
    if (!beforeSet.has(line)) {
      lines.push(`+ ${line}`);
    }
  }
  return lines;
}

/** Read the existing instructions file (if any) and compute what would be
 * written, without writing anything. Always safe to call. */
export async function planInstructionsWrite(
  fs: FsPort,
  filePath: string,
  seed: InstructionsSeed,
): Promise<DiffResult> {
  const exists = await fs.exists(filePath);
  const existing = exists ? await fs.readFile(filePath) : undefined;
  const finalContent = composeFinalContent(existing, buildManagedBlock(seed));
  const lines = diffLines(existing ?? '', finalContent);
  return { unchanged: lines.length === 0, lines, finalContent };
}

/** Write the planned content — but only when `approved` is true. Never
 * writes silently (the design notes: "writes only after approval. Nothing
 * silently replaced."). Returns whether a write happened. */
export async function writeInstructions(
  fs: FsPort,
  filePath: string,
  plan: DiffResult,
  approved: boolean,
): Promise<{ written: boolean; reason?: string }> {
  if (!approved) {
    return { written: false, reason: 'not approved' };
  }
  if (plan.unchanged) {
    return { written: false, reason: 'already up to date' };
  }
  // Create the folder (a fresh machine has no `prompts` folder yet) and the file, then prove it is there.
  await fs.mkdirp(dirnameOf(filePath));
  await fs.writeFile(filePath, plan.finalContent);
  if (!(await fs.exists(filePath))) {
    throw new Error(`wrote ${INSTRUCTIONS_FILENAME} but it is not on disk at ${filePath}`);
  }
  return { written: true };
}

function dirnameOf(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx === -1 ? '.' : filePath.slice(0, idx);
}

/** Verify step's proof: confirms Copilot Chat's own settings currently list
 * the file's directory as an active instructions location, and that the
 * file itself is on disk. There is no public API that reports which files
 * Copilot Chat has actually loaded, so a pass here is "as loaded as this
 * milestone can prove," and a miss says so plainly rather than guessing. */
export async function verifyInstructionsLoaded(
  fs: FsPort,
  config: InstructionsConfigPort,
  filePath: string,
  dir: string,
): Promise<{ ok: boolean; detail: string }> {
  const fileExists = await fs.exists(filePath);
  if (!fileExists) {
    return { ok: false, detail: `couldn't confirm — ${INSTRUCTIONS_FILENAME} is not on disk at ${filePath}. It has not been written yet: press Show what will be written, then Write this file` };
  }
  const active = await isEffectiveInstructionsDir(config, dir);
  if (!active) {
    return {
      ok: false,
      detail: `couldn't confirm — the file exists, but ${dir} is not an active chat.instructionsFilesLocations entry`,
    };
  }
  return { ok: true, detail: 'loaded' };
}
