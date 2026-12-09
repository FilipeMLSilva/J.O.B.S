// "the blanket": Adaptive Mechanism suppresses the user's Copilot mechanism WITHOUT moving or deleting anything,
// through the switches VS Code itself provides (the feasibility table is in the design notes).
//
// - Four user-level settings are written: where agents, skills, instruction files and hooks are read from (the user's
//   folders switched to `false`). MCP servers are NOT touched: VS Code has no user-level switch for them (the real-window
//   run found `chat.mcp.deniedServers` is policy-only). J.O.B.S's own agents and the agents the person
//   INTEGRATED in the Agents view stay visible, because J.O.B.S mirrors copies of them into its own folder
//   (`~/.jobs/agents`), which the same setting turns on. The originals are never touched.
// - Before writing, the exact user-level value of each key is saved ("had it or not", and the value) in
//   `~/.jobs/blanket.json`. Turning J.O.B.S off and uninstalling write that back, key by key. A key the person changed
//   since is left as they have it and listed, never overwritten.
// - Some kinds have no switch (prompt files in the profile folder, the Copilot CLI's own config). They are listed as
//   "can't be suppressed in Adaptive; Expose moves it". A suppression is never faked by moving files.
//
// Pure: every effect goes through the two ports.

import { augmentAgent } from './augment.js';
import { userMcpServerNames } from './atlassian.js';

export const AGENTS_KEY = 'chat.agentFilesLocations';
export const SKILLS_KEY = 'chat.agentSkillsLocations';
export const INSTRUCTIONS_KEY = 'chat.instructionsFilesLocations';
export const HOOKS_KEY = 'chat.hookFilesLocations';
export const BLANKET_KEYS = [AGENTS_KEY, SKILLS_KEY, INSTRUCTIONS_KEY, HOOKS_KEY] as const;

/** The user-level Copilot folders VS Code reads by default, per kind. Only `~/` paths are valid user-level keys. Other tools' folders
 * (VS Code also reads some) are deliberately not listed: J.O.B.S is for a Copilot-only setup, and the package scan forbids the lab's paths. */
export const USER_LOCATIONS: Readonly<Record<string, readonly string[]>> = {
  [AGENTS_KEY]: ['~/.copilot/agents'],
  [SKILLS_KEY]: ['~/.agents/skills', '~/.copilot/skills'],
  [INSTRUCTIONS_KEY]: ['~/.copilot/instructions'],
  [HOOKS_KEY]: ['~/.copilot/hooks'],
};

/** J.O.B.S's own folder under the home folder, and the agent mirror VS Code is told to read. */
export const JOBS_HOME_DIR = '.jobs';
export const MIRROR_SETTING_PATH = '~/.jobs/agents';
export const SNAPSHOT_FILE = 'blanket.json';

export interface KindLabel {
  key: string;
  kind: string;
}
export const KIND_LABELS: readonly KindLabel[] = [
  { key: AGENTS_KEY, kind: 'agents' },
  { key: SKILLS_KEY, kind: 'skills' },
  { key: INSTRUCTIONS_KEY, kind: 'instruction files' },
  { key: HOOKS_KEY, kind: 'hooks' },
];

/** What has no switch. Shown in the Agents view and the first-run approval, never faked. */
export const NO_SWITCH: readonly { kind: string; where: string; why: string }[] = [
  { kind: 'prompt files', where: 'your VS Code profile\'s prompts folder', why: 'VS Code always reads it and has no setting to turn it off' },
  { kind: 'agents and instructions in your VS Code profile', where: 'the prompts folder of your VS Code user profile', why: 'VS Code always reads it and has no setting to turn it off' },
  { kind: 'MCP servers', where: 'your VS Code mcp.json and ~/.copilot/mcp-config.json', why: 'VS Code lets only an organisation policy deny MCP servers (chat.mcp.deniedServers is not a user setting), and the all-or-nothing chat.mcp.access would also switch off the J.O.B.S connector' },
  { kind: 'the Copilot CLI\'s own config', where: '~/.copilot/settings.json and mcp-config.json', why: 'the CLI has no persistent switch, only per-run flags' },
];
export const NO_SWITCH_SUFFIX = "can't be suppressed in Adaptive; Expose moves it";

export interface SettingsPort {
  /** The user-level (global) value of a setting; `undefined` when it is not set there. */
  getGlobal(key: string): unknown;
  /** Set the user-level value; `undefined` removes the key. May throw when VS Code refuses (unknown key, policy, file in use). */
  setGlobal(key: string, value: unknown): Promise<void>;
}

export interface BlanketFsPort {
  readFile(file: string): string | undefined;
  writeFile(file: string, text: string): void;
  mkdirp(dir: string): void;
  /** Remove a file, or a folder with its contents. Silent when it does not exist. */
  remove(path: string): void;
  /** File names in a folder; empty when it does not exist. */
  readdir(dir: string): string[];
}

export interface KeyRecord {
  /** The person had set this key at user level before the blanket. */
  had: boolean;
  before?: unknown;
  /** What J.O.B.S wrote. */
  wrote: unknown;
}

export interface Snapshot {
  version: 1;
  appliedAt: string;
  keys: Record<string, KeyRecord>;
}

export interface BlanketPaths {
  /** `~/.jobs` */
  jobsHome: string;
  join(...parts: string[]): string;
}

export interface Conflict {
  key: string;
  why: string;
}

export interface ApplyResult {
  applied: string[];
  unsupported: { key: string; reason: string }[];
  conflicts: Conflict[];
}

export interface LiftResult {
  restored: string[];
  conflicts: Conflict[];
  /** False when nothing had been applied. */
  wasOn: boolean;
}

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'undefined';
}

export function sameValue(a: unknown, b: unknown): boolean {
  return canon(a) === canon(b);
}

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {};
}

/** The value to write for one key, given what the person had: their entries kept, the user folders switched off. */
export function desiredValue(key: string, before: unknown): unknown {
  const out = asObject(before);
  for (const p of USER_LOCATIONS[key] ?? []) out[p] = false;
  if (key === AGENTS_KEY) out[MIRROR_SETTING_PATH] = true;
  return out;
}

export function snapshotPath(p: BlanketPaths): string {
  return p.join(p.jobsHome, SNAPSHOT_FILE);
}

export function readSnapshot(fs: BlanketFsPort, p: BlanketPaths): Snapshot | undefined {
  const text = fs.readFile(snapshotPath(p));
  if (text === undefined) return undefined;
  try {
    const s = JSON.parse(text) as Snapshot;
    return s && s.version === 1 && s.keys && typeof s.keys === 'object' ? s : undefined;
  } catch {
    return undefined;
  }
}

function writeSnapshot(fs: BlanketFsPort, p: BlanketPaths, s: Snapshot): void {
  fs.mkdirp(p.jobsHome);
  fs.writeFile(snapshotPath(p), JSON.stringify(s, null, 2) + '\n');
}

export function isOn(fs: BlanketFsPort, p: BlanketPaths): boolean {
  return readSnapshot(fs, p) !== undefined;
}

export interface ApplyContext {
  now: string;
}

/**
 * Put the blanket on, or bring it up to date when it is already on. The snapshot is
 * written BEFORE any setting changes, so a crash half way leaves something the uninstall hook can restore.
 */
export async function applyBlanket(settings: SettingsPort, fs: BlanketFsPort, p: BlanketPaths, ctx: ApplyContext): Promise<ApplyResult> {
  const result: ApplyResult = { applied: [], unsupported: [], conflicts: [] };
  const existing = readSnapshot(fs, p);
  const snap: Snapshot = existing ?? { version: 1, appliedAt: ctx.now, keys: {} };
  const plan: { key: string; desired: unknown; rec: KeyRecord }[] = [];
  for (const key of BLANKET_KEYS) {
    const current = settings.getGlobal(key);
    const old = snap.keys[key];
    if (old) {
      // Already on: the base is what the person had before, not what J.O.B.S wrote.
      const desired = desiredValue(key, old.had ? old.before : undefined);
      if (sameValue(current, desired)) continue;
      if (!sameValue(current, old.wrote)) {
        result.conflicts.push({ key, why: 'you changed this setting since J.O.B.S wrote it, so it was left as you have it' });
        continue;
      }
      plan.push({ key, desired, rec: { had: old.had, ...(old.had ? { before: old.before } : {}), wrote: desired } });
    } else {
      const desired = desiredValue(key, current);
      plan.push({ key, desired, rec: { had: current !== undefined, ...(current !== undefined ? { before: current } : {}), wrote: desired } });
    }
  }
  if (plan.length === 0) return result;
  for (const e of plan) snap.keys[e.key] = e.rec;
  writeSnapshot(fs, p, snap);
  for (const e of plan) {
    try {
      await settings.setGlobal(e.key, e.desired);
      result.applied.push(e.key);
    } catch (err) {
      result.unsupported.push({ key: e.key, reason: err instanceof Error ? err.message : String(err) });
      // The write did not happen, so there is nothing to restore for this key.
      delete snap.keys[e.key];
    }
  }
  if (Object.keys(snap.keys).length === 0) fs.remove(snapshotPath(p));
  else writeSnapshot(fs, p, snap);
  return result;
}

/** Take the blanket off: write each key back exactly, then remove the mirror and the snapshot. */
export async function liftBlanket(settings: SettingsPort, fs: BlanketFsPort, p: BlanketPaths): Promise<LiftResult> {
  const snap = readSnapshot(fs, p);
  const result: LiftResult = { restored: [], conflicts: [], wasOn: snap !== undefined };
  if (!snap) return result;
  const refused: Record<string, KeyRecord> = {};
  for (const [key, rec] of Object.entries(snap.keys)) {
    const current = settings.getGlobal(key);
    if (!sameValue(current, rec.wrote)) {
      result.conflicts.push({ key, why: 'you changed this setting since J.O.B.S wrote it, so it was left as you have it' });
      continue;
    }
    try {
      await settings.setGlobal(key, rec.had ? rec.before : undefined);
      result.restored.push(key);
    } catch (err) {
      result.conflicts.push({ key, why: `VS Code refused to write it back: ${err instanceof Error ? err.message : String(err)}` });
      refused[key] = rec;
    }
  }
  if (Object.keys(refused).length > 0) {
    // Keep what could not be written back, so the next attempt (or the uninstall hook) can finish the job.
    writeSnapshot(fs, p, { ...snap, keys: refused });
    return result;
  }
  fs.remove(p.join(p.jobsHome, 'agents'));
  fs.remove(snapshotPath(p));
  if (fs.readdir(p.jobsHome).length === 0) fs.remove(p.jobsHome);
  return result;
}

// ------------------------------------------------------------------------ the agent mirror

export interface MirrorInput {
  /** `~/.copilot/agents` */
  userAgentsDir: string;
  /** `~/.jobs/agents` */
  mirrorDir: string;
  /** The names of the agents the person integrated. */
  integrated: readonly string[];
  /** The extension id (`publisher.name`), so the handoff tools an agent gets are written in the form VS Code's validator calls clean. Absent: bare names. */
  toolPrefix?: string;
  join(...parts: string[]): string;
}

export interface MirrorResult {
  written: string[];
  removed: string[];
}

const JOBS_OWN = ['jobs-dev.agent.md', 'jobs-po.agent.md'];

/** Copy J.O.B.S's own agents and the integrated ones into the mirror folder; delete what no longer belongs there. */
export function syncMirror(fs: BlanketFsPort, m: MirrorInput): MirrorResult {
  const wanted = new Map<string, string>();
  for (const f of JOBS_OWN) {
    const t = fs.readFile(m.join(m.userAgentsDir, f));
    if (t !== undefined) wanted.set(f, t);
  }
  for (const name of m.integrated) {
    for (const cand of [`${name}.agent.md`, `${name}.md`]) {
      const t = fs.readFile(m.join(m.userAgentsDir, cand));
      if (t !== undefined) {
        wanted.set(`${name}.agent.md`, t);
        break;
      }
    }
  }
  const result: MirrorResult = { written: [], removed: [] };
  fs.mkdirp(m.mirrorDir);
  for (const [file, original] of [...wanted].sort(([a], [b]) => a.localeCompare(b))) {
    // The copy (never the user's file) gets the J.O.B.S handoff tools when it already lists tools; the drift check compares against it.
    const text = augmentAgent(original, m.toolPrefix);
    if (fs.readFile(m.join(m.mirrorDir, file)) !== text) {
      fs.writeFile(m.join(m.mirrorDir, file), text);
      result.written.push(file);
    }
  }
  for (const file of fs.readdir(m.mirrorDir)) {
    if (!wanted.has(file)) {
      fs.remove(m.join(m.mirrorDir, file));
      result.removed.push(file);
    }
  }
  return result;
}

// ------------------------------------------------------------------------ MCP servers

/** Server names in an `mcp.json` (VS Code: `servers`) or `mcp-config.json` (the CLI: `mcpServers`), J.O.B.S's own left out. */
export function mcpServerNames(parsed: unknown): string[] {
  return userMcpServerNames([parsed]);
}

/** What a human reads: which kinds the blanket suppresses and which it cannot. */
export function blanketSummary(snap: Snapshot | undefined): { suppressed: string[]; noSwitch: string[] } {
  const suppressed = snap ? KIND_LABELS.filter((l) => snap.keys[l.key]).map((l) => l.kind) : [];
  return { suppressed, noSwitch: NO_SWITCH.map((n) => `${n.kind} (${n.where}) ${NO_SWITCH_SUFFIX}`) };
}
