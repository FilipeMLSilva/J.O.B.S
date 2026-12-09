// Step 7 — Memory & privacy (the design notes A5 / the local record).
// Deterministic settings, no proof — the record itself widens at B3. This
// step just records what the user allows and writes it where B3's record
// store can read it later.

import type { FsPort } from './ports.js';

export interface MemorySettings {
  recordFiles: boolean;
  recordGit: boolean;
  recordTerminal: boolean;
  recordChat: boolean;
  neverRecordGlobs: string[];
  pauseHotkey: string;
}

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  recordFiles: true,
  recordGit: true,
  recordTerminal: true,
  recordChat: true,
  neverRecordGlobs: ['**/.env', '**/secrets/**', '**/node_modules/**'],
  pauseHotkey: 'ctrl+alt+p',
};

/** A pause shortcut like ctrl+alt+p (the wizard's field and the Setup agent's `memory` key check the same). */
export const MEMORY_HOTKEY = /^((ctrl|alt|shift|cmd|meta)\+)+([a-z0-9]|f([1-9]|1[0-2]))$/i;

const MEMORY_BOOLEANS = ['recordFiles', 'recordGit', 'recordTerminal', 'recordChat'] as const;
const MEMORY_FIELDS: ReadonlySet<string> = new Set<string>([...MEMORY_BOOLEANS, 'neverRecordGlobs', 'pauseHotkey']);

/**
 * The Setup agent's `memory` value: "defaults" (keep the defaults), or an object with any of MemorySettings' fields, each checked (the four
 * switches true or false, the globs a list of at most 100 patterns under 200 characters, the shortcut like ctrl+alt+p). A field not given keeps
 * its default; an unknown field is refused.
 */
export function memorySettingsFrom(value: unknown): { ok: true; settings: MemorySettings } | { ok: false; error: string } {
  if (typeof value === 'string' && /^\s*(defaults?|keep( the)? defaults?)\s*$/i.test(value)) return { ok: true, settings: { ...DEFAULT_MEMORY_SETTINGS, neverRecordGlobs: [...DEFAULT_MEMORY_SETTINGS.neverRecordGlobs] } };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'The memory choices are "defaults" or an object with any of recordFiles, recordGit, recordTerminal, recordChat (true or false), neverRecordGlobs (a list of path patterns) and pauseHotkey (like ctrl+alt+p).' };
  const v = value as Record<string, unknown>;
  const unknown = Object.keys(v).find((k) => !MEMORY_FIELDS.has(k));
  if (unknown) return { ok: false, error: `"${unknown.slice(0, 40)}" is not a memory choice (the choices are recordFiles, recordGit, recordTerminal, recordChat, neverRecordGlobs and pauseHotkey).` };
  const out: MemorySettings = { ...DEFAULT_MEMORY_SETTINGS, neverRecordGlobs: [...DEFAULT_MEMORY_SETTINGS.neverRecordGlobs] };
  for (const k of MEMORY_BOOLEANS) {
    if (!(k in v)) continue;
    if (typeof v[k] !== 'boolean') return { ok: false, error: `${k} is true or false.` };
    out[k] = v[k] as boolean;
  }
  if ('neverRecordGlobs' in v) {
    const g = v.neverRecordGlobs;
    if (!Array.isArray(g) || g.some((x) => typeof x !== 'string')) return { ok: false, error: 'neverRecordGlobs is a list of path patterns, like ["**/.env", "**/secrets/**"].' };
    const list = (g as string[]).map((x) => x.trim()).filter(Boolean);
    if (list.some((x) => x.length > 200)) return { ok: false, error: 'Each neverRecordGlobs pattern must be under 200 characters.' };
    if (list.length > 100) return { ok: false, error: 'Use at most 100 neverRecordGlobs patterns.' };
    out.neverRecordGlobs = list;
  }
  if ('pauseHotkey' in v) {
    if (typeof v.pauseHotkey !== 'string' || !MEMORY_HOTKEY.test(v.pauseHotkey.trim())) return { ok: false, error: 'pauseHotkey is a shortcut like ctrl+alt+p.' };
    out.pauseHotkey = v.pauseHotkey.trim();
  }
  return { ok: true, settings: out };
}

/** The memory choices in words, one per line: what the confirmation card and jobsSetupRead show. */
export function describeMemorySettings(s: MemorySettings): string[] {
  const kept = (on: boolean): string => (on ? 'remembered' : 'not remembered');
  return [
    `Files I work on (recordFiles): ${kept(s.recordFiles)}`,
    `Git activity (recordGit): ${kept(s.recordGit)}`,
    `Terminal commands (recordTerminal): ${kept(s.recordTerminal)}`,
    `Chat prompts (recordChat): ${kept(s.recordChat)}`,
    `Never recorded (neverRecordGlobs): ${s.neverRecordGlobs.join(', ') || 'nothing excluded'}`,
    `Pause shortcut (pauseHotkey): ${s.pauseHotkey}`,
  ];
}

export async function writeMemorySettings(fs: FsPort, path: string, settings: MemorySettings): Promise<void> {
  await fs.writeFile(path, JSON.stringify(settings, null, 2) + '\n');
}
