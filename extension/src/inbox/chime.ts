//

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CHIME_FILES, type Chime } from './sounds.js';

export interface ChimeCommand {
  command: string;
  args: string[];
}

/** The player for a platform, or `undefined` when there is none to try. */
export function chimeCommand(platform: NodeJS.Platform, file: string): ChimeCommand | undefined {
  if (platform === 'darwin') return { command: 'afplay', args: [file] };
  if (platform === 'win32') {
    const quoted = file.replace(/'/g, "''");
    return { command: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', `(New-Object Media.SoundPlayer '${quoted}').PlaySync()`] };
  }
  return { command: 'paplay', args: [file] };
}

export function chimePath(mediaDir: string, chime: Chime): string {
  return path.join(mediaDir, 'sounds', CHIME_FILES[chime]);
}

/** Fire and forget. Returns whether a player was started. */
export function playChime(mediaDir: string, chime: Chime, platform: NodeJS.Platform = process.platform): boolean {
  const file = chimePath(mediaDir, chime);
  if (!fs.existsSync(file)) return false;
  const cmd = chimeCommand(platform, file);
  if (!cmd) return false;
  try {
    const child = spawn(cmd.command, cmd.args, { stdio: 'ignore', windowsHide: true, detached: false });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}
