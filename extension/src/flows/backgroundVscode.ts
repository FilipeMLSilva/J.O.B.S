// The window's side of the flows with VS Code closed: it says it is alive, and keeps the background process, its settings and the sign-in
// entry as they should be: there while a flow is on and the setting allows it, gone otherwise. Never imported by a test; `background.ts` and `signin.ts` are.

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { InboxFilters } from '../inbox/engine.js';
import { nodeRunner } from '../secrets/keychainMirrorVscode.js';
import { helperPath, resolveSidecarCommand } from '../sidecarCommand.js';
import { backgroundKeeper, BEAT_MS, beat, gone, alive, type BackgroundConfig } from './background.js';
import type { FlowShelf } from './shelf.js';
import { atSignIn, startNow, type SystemPorts } from './signin.js';

/** The settings the process reads, by name: what it needs for the lists and the limits, and nothing else. */
const TAKEN = ['repo', 'github.host', 'routing.repos', 'context.maxChars', 'jira.projectKey', 'tunables', 'budget.maxModelRequestsPerRun', 'budget.maxModelRequestsPerDay'];

export function wireBackground(context: vscode.ExtensionContext, shelf: FlowShelf, hide: () => InboxFilters | undefined, log: (line: string) => void): () => void {
  const storage = context.globalStorageUri.fsPath;
  const helper = helperPath(context.extensionPath);
  const sys: SystemPorts = {
    platform: process.platform,
    home: os.homedir(),
    ...(process.env.XDG_CONFIG_HOME ? { configHome: process.env.XDG_CONFIG_HOME } : {}),
    ...(helper ? { helper } : {}),
    run: nodeRunner.run,
    launch: (file, args, env) => {
      const child = spawn(file, [...args], { detached: true, stdio: 'ignore', windowsHide: true, cwd: storage, env: { ...process.env, ...env } });
      child.on('error', (err) => log(`the background process did not start: ${err.message}`));
      child.unref();
    },
  };
  const script = path.join(context.extensionPath, 'dist', 'background.js');
  const config = (): BackgroundConfig => {
    const cfg = vscode.workspace.getConfiguration('jobs');
    const settings: Record<string, unknown> = { 'jobs.headless.sidecar': resolveSidecarCommand(context.extensionPath).command, 'jobs.headless.workspaceRoot': vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? storage };
    for (const k of TAKEN) {
      const v = cfg.get<unknown>(k);
      if (v !== undefined && v !== '' && v !== null) settings[`jobs.${k}`] = v;
    }
    const h = hide();
    return { script, settings, ...(helper ? { helper } : {}), ...(h ? { hide: h } : {}), secrets: cfg.get<boolean>('secrets.keychainMirror') !== false };
  };
  const keep = backgroundKeeper({
    storage,
    wanted: async () => vscode.workspace.getConfiguration('jobs').get<boolean>('flows.background', true) && fs.existsSync(script) && (await shelf.all()).some((f) => f.on),
    config,
    start: () => startNow(sys, { code: process.execPath, script, storage }),
    signIn: async (on) => {
      if (process.env.JOBS_NO_SIGN_IN === '1') return; // a test window leaves the sign-in of this PC alone
      if (!(await atSignIn(sys, on ? { code: process.execPath, script, storage } : undefined)) && on) log('the system did not take the start at sign-in: the flows go on in the background until this PC restarts');
    },
    now: () => Date.now(),
  });
  const look = (): void => void beat(storage, 'window', Date.now()).then(keep).catch((err: unknown) => log(err instanceof Error ? err.message : String(err)));
  look();
  const timer = setInterval(look, BEAT_MS);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('jobs') && look()),
    { dispose: () => (clearInterval(timer), void alive(storage, 'window', Date.now()).then((pid) => (pid === process.pid ? gone(storage, 'window') : undefined))) },
  );
  return look;
}
