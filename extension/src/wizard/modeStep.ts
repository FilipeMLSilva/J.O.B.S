// Step 6 — Mode (the design notes, "Mode gate" / Kink text: "Devs is
// focused on Maintenance and Development. PO is focused on User Story
// refinement and User story creation"). The wizard only sets the *default*
// mode a workspace opens in; the hard boundary itself (dev-only tools
// absent from PO's allow-list at execution) is enforced in `jobs-guard` at
// milestone P2 — this step does not and must not re-implement that gate.

import type { FsPort } from './ports.js';
import type { ExecMode } from './types.js';

export const DEFAULT_MODE: ExecMode = 'dev';

export function describeModeRestriction(mode: ExecMode): string {
  return mode === 'dev'
    ? 'In Dev mode it cannot: refine or create a user story.'
    : 'In PO mode it cannot: use the coding agent, write repo files, create a branch, or open/review a PR.';
}

export interface ModeSettings {
  defaultMode: ExecMode;
}

export async function writeModeDefault(fs: FsPort, path: string, mode: ExecMode): Promise<void> {
  const settings: ModeSettings = { defaultMode: mode };
  await fs.writeFile(path, JSON.stringify(settings, null, 2) + '\n');
}

export async function readModeDefault(fs: FsPort, path: string): Promise<ExecMode> {
  if (!(await fs.exists(path))) {
    return DEFAULT_MODE;
  }
  try {
    const parsed = JSON.parse(await fs.readFile(path)) as Partial<ModeSettings>;
    return parsed.defaultMode === 'po' ? 'po' : 'dev';
  } catch {
    return DEFAULT_MODE;
  }
}
