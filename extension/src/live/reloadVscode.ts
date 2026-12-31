// The `vscode` side of reload.ts (stage L): the dependants contribute themselves here when they are built, and `registerLiveReload`
// turns the editor's change events into calls on the one LiveReload. Never imported by a test.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { watchFileChange } from './fileWatch.js';
import { Coalescer, credentialOfSecret, kindsOf, LiveReload, type ChangeKind, type ReloadPorts, type ReloadViewer } from './reload.js';

const hub: ReloadPorts = { signal: (text) => signalToUser(text) };
const viewers: ReloadViewer[] = [];

/** The one visible signal: a short line in the status bar for a few seconds. Never a modal, never a toast that has to be dismissed. */
export function signalToUser(text: string): void {
  vscode.window.setStatusBarMessage(`$(check) J.O.B.S: ${text}`, 4000);
}

/** A part of J.O.B.S says what it can reset. Called when the part is built; the last contribution of a kind wins. */
export function contributeReload(part: Partial<Omit<ReloadPorts, 'signal' | 'viewers'>> & { viewers?: readonly ReloadViewer[] }): void {
  const { viewers: more, ...rest } = part;
  Object.assign(hub, rest);
  if (more) viewers.push(...more);
  hub.viewers = viewers;
}

let reload: LiveReload | undefined;
/** The coordinator, for the credential and model listeners and for tests of the wiring. */
export function liveReload(): LiveReload {
  reload ??= new LiveReload({ get feed() { return hub.feed; }, get viewers() { return hub.viewers; }, get defaultHost() { return hub.defaultHost; }, get prServices() { return hub.prServices; }, get github() { return hub.github; }, get hostNow() { return hub.hostNow; }, get connector() { return hub.connector; }, get jira() { return hub.jira; }, get confluence() { return hub.confluence; }, get models() { return hub.models; }, get contextBar() { return hub.contextBar; }, signal: (t) => hub.signal(t), log: (l) => console.log(l) });
  return reload;
}

/** Where gh keeps `hosts.yml`: GH_CONFIG_DIR, else the XDG config folder, else `~/.config/gh` (`%AppData%/GitHub CLI` on Windows). */
export function ghConfigDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  if (env.GH_CONFIG_DIR) return env.GH_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, 'gh');
  if (platform === 'win32' && env.AppData) return path.join(env.AppData, 'GitHub CLI');
  return path.join(home, '.config', 'gh');
}

const realTimers = { setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms), clearTimeout: (h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>) };

export function registerLiveReload(context: vscode.ExtensionContext): void {
  const settings = new Coalescer<{ kinds: ChangeKind[]; at: number }>(realTimers, 200, (batches) => {
    const kinds = [...new Set(batches.flatMap((b) => b.kinds))];
    void liveReload().settingsChanged(kinds, Math.min(...batches.map((b) => b.at))).catch((err: unknown) => console.log(`[jobs-reload] settings reload failed: ${err instanceof Error ? err.message : String(err)}`));
  });
  const credentials = new Coalescer<{ which: 'github' | 'jira' | 'confluence'; at: number }>(realTimers, 300, (batch) => {
    for (const which of new Set(batch.map((b) => b.which))) {
      const at = Math.min(...batch.filter((b) => b.which === which).map((b) => b.at));
      void liveReload().credentialsChanged(which, at).catch((err: unknown) => console.log(`[jobs-reload] credential reload failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  });
  const models = new Coalescer<number>(realTimers, 500, () => {
    void liveReload().modelsChanged().catch((err: unknown) => console.log(`[jobs-reload] model reload failed: ${err instanceof Error ? err.message : String(err)}`));
  });
  // The Jira connector's launch config: an edit of mcp.json in J.O.B.S storage restarts the connector with it.
  const mcpFile = new Coalescer<number>(realTimers, 400, (times) => {
    void liveReload().mcpConfigChanged(Math.min(...times)).catch((err: unknown) => console.log(`[jobs-reload] connector reload failed: ${err instanceof Error ? err.message : String(err)}`));
  });
  const storage = context.globalStorageUri.fsPath;
  try {
    fs.mkdirSync(storage, { recursive: true });
  } catch {
    // watching then fails softly below
  }
  const mcpWatch = watchFileChange(storage, 'mcp.json', () => mcpFile.push(Date.now()), { log: (l) => console.log(l) });
  // Gh's own sign-in file changed, so the
  // remembered GitHub credential is dropped and the next call asks the chain (and gh) again
  const ghWatch = watchFileChange(ghConfigDir(), 'hosts.yml', () => credentials.push({ which: 'github', at: Date.now() }), { log: (l) => console.log(l) });
  context.subscriptions.push(
    { dispose: () => settings.dispose() },
    { dispose: () => mcpFile.dispose() },
    mcpWatch,
    ghWatch,
    { dispose: () => credentials.dispose() },
    // A GitHub token or a Jira PAT / token stored, changed or deleted (SecretStorage), and a VS Code sign-in or sign-out.
    context.secrets.onDidChange((e) => {
      const which = credentialOfSecret(e.key);
      if (which) credentials.push({ which, at: Date.now() });
    }),
    vscode.authentication.onDidChangeSessions((e) => {
      if (e.provider.id === 'github' || e.provider.id === 'github-enterprise') credentials.push({ which: 'github', at: Date.now() });
    }),
    // A model appeared or went away (a sign-in, an entitlement change): selection by role runs again.
    vscode.lm.onDidChangeChatModels(() => {
      models.push(Date.now());
    }),
    { dispose: () => models.dispose() },
    // Another folder in the window: `gh repo view` runs there now, so the repo (and with it the host) is worked out again.
    vscode.workspace.onDidChangeWorkspaceFolders(() => settings.push({ kinds: ['repo'], at: Date.now() })),
    vscode.workspace.onDidChangeConfiguration((e) => {
      const kinds = kindsOf((section) => e.affectsConfiguration(section));
      if (kinds.length > 0) settings.push({ kinds, at: Date.now() });
    }),
  );
}
