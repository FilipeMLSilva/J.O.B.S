// What the system does for the flows with VS Code closed: run the background process when the person signs in, start it now, show a notice,
// and keep the tokens where that process can read them. Each system its own way, always for this person only and never as administrator. Free of `vscode`.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { MirrorRunner } from '../secrets/keychainMirror.js';

export interface SystemPorts {
  platform: NodeJS.Platform;
  home: string;
  /** Linux: where the person's own settings live, when it is not `~/.config`. */
  configHome?: string;
  /** `jobs-helper.exe`, on Windows. */
  helper?: string;
  run: MirrorRunner['run'];
  /** Starts a program that outlives this one, with no window. */
  launch(file: string, args: readonly string[], env: Readonly<Record<string, string>>): void;
}

/** What runs: VS Code's own program as plain Node, the script, and the folder of the storage. */
export interface Background {
  code: string;
  script: string;
  storage: string;
}

export const AGENT = 'jobs.flows';
const AS_NODE = { ELECTRON_RUN_AS_NODE: '1' } as const;
const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** One word of a desktop entry's Exec line: in quotes, with what it reads as special escaped (twice where the entry itself reads the backslash first). */
const word = (s: string): string => `"${s.replace(/\\/g, '\\\\\\\\').replace(/(["`$])/g, '\\\\$1').replace(/%/g, '%%')}"`;

export const agentFile = (p: SystemPorts): string => path.join(p.home, 'Library', 'LaunchAgents', `${AGENT}.plist`);
export const autostartFile = (p: SystemPorts): string => path.join(p.configHome || path.join(p.home, '.config'), 'autostart', 'jobs-flows.desktop');

export const plist = (b: Background): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${AGENT}</string>
<key>ProgramArguments</key><array><string>${xml(b.code)}</string><string>${xml(b.script)}</string><string>${xml(b.storage)}</string></array>
<key>EnvironmentVariables</key><dict><key>ELECTRON_RUN_AS_NODE</key><string>1</string></dict>
<key>RunAtLoad</key><true/>
<key>ProcessType</key><string>Background</string>
</dict></plist>
`;

export const desktopEntry = (b: Background): string => `[Desktop Entry]
Type=Application
Name=J.O.B.S flows
Comment=Carries the flows that are on while VS Code is closed
Exec=env ELECTRON_RUN_AS_NODE=1 ${[b.code, b.script, b.storage].map(word).join(' ')}
NoDisplay=true
X-GNOME-Autostart-enabled=true
`;

async function put(file: string, text: string): Promise<boolean> {
  try {
    if ((await fs.readFile(file, 'utf8').catch(() => undefined)) === text) return true;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text, 'utf8');
    return true;
  } catch {
    return false;
  }
}
const drop = (file: string): Promise<boolean> => fs.rm(file, { force: true }).then(() => true, () => false);

/** At sign-in from now on (`b`), or no more. False when the system did not take it; the flows then still go on until the PC restarts. */
export async function atSignIn(p: SystemPorts, b: Background | undefined): Promise<boolean> {
  if (p.platform === 'win32') {
    if (!p.helper) return false;
    return (await p.run(p.helper, b ? ['signin', 'on', b.code, b.script, b.storage] : ['signin', 'off'])).code === 0;
  }
  const file = p.platform === 'darwin' ? agentFile(p) : autostartFile(p);
  return b ? put(file, p.platform === 'darwin' ? plist(b) : desktopEntry(b)) : drop(file);
}

export const startNow = (p: SystemPorts, b: Background): void => p.launch(b.code, [b.script, b.storage], AS_NODE);

/** A notice of the system, for when no window is open. Without the means for it nothing is lost: it is in the feed, and VS Code says it when it opens. */
export async function systemNotice(p: Pick<SystemPorts, 'platform' | 'helper' | 'run'>, text: string): Promise<boolean> {
  const line = text.replace(/\s+/g, ' ').trim().slice(0, 240);
  if (p.platform === 'win32') return !!p.helper && (await p.run(p.helper, ['notify'], `J.O.B.S\n${line}`)).code === 0;
  if (p.platform === 'darwin') return (await p.run('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "J.O.B.S"', '-e', 'end run', '--', line])).code === 0;
  return (await p.run('notify-send', ['--app-name=J.O.B.S', '--', 'J.O.B.S', line])).code === 0;
}
