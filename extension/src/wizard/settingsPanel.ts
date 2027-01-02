// C12: the settings page's production wiring. Settings come from the
// extension's own package.json, so a new `jobs.*` setting appears here with no
// further change. Writes go to the Global (user) scope. Never imported by a
// test (needs `vscode`); the logic is settingsModel.ts / settingsCore.ts.

import * as vscode from 'vscode';
import { uiOptionsFor } from '../ui/assets.js';
import { registerConfigureChat } from './configureChatVscode.js';
import { registerFlowChat } from '../flows/chatVscode.js';
import { navCommand } from '../ui/chrome.js';
import { handleSettingsMessage } from './settingsCore.js';
import { isLocalBuildVersion } from '../expose/core.js';
import { isExposedNow, isLiveNow } from '../expose/index.js';
import { EXTENSION_VERSION } from '../version.js';
import { buildSettingsHtml, exposedMarkerText, renderRow, type SettingsExtras } from './settingsHtml.js';
import { buildDefs, notRegisteredText, NOT_REGISTERED_ERROR, readSchemas, screenOf, type SettingState, type SettingsStore } from './settingsModel.js';
import { FileViewerCache } from '../viewers/cache.js';
import { ignorePreviewFrom } from '../queue/ignore.js';
import { savedFilterQuery, savedFilters, testFilter } from '../itsm/filterTest.js';
import { knownItsmTypes } from '../itsm/classes.js';
import { vsCodeServiceNow } from '../servicenow/vscodeServiceNow.js';

/** The installed J.O.B.S as VS Code knows it: its manifest says which settings VS Code accepts (live mode may run a newer build). */
function installedJobs(): { version?: string; keys?: Set<string> } {
  const pkg = vscode.extensions.getExtension('filipemlsilva.jobs')?.packageJSON as { version?: unknown; contributes?: { configuration?: Parameters<typeof readSchemas>[0] } } | undefined;
  if (!pkg) return {};
  return { ...(typeof pkg.version === 'string' ? { version: pkg.version } : {}), keys: new Set(Object.keys(readSchemas(pkg.contributes?.configuration))) };
}

export class VsCodeSettingsStore implements SettingsStore {
  get installedVersion(): string | undefined {
    return installedJobs().version;
  }

  /** A `jobs.*` setting the installed J.O.B.S does not contribute is unknown to VS Code, and a write to it is refused. */
  registered(key: string): boolean {
    if (!key.startsWith('jobs.')) return true;
    const keys = installedJobs().keys;
    if (keys) return keys.has(key);
    return vscode.workspace.getConfiguration().inspect(key) !== undefined;
  }

  read(key: string): SettingState {
    const cfg = vscode.workspace.getConfiguration();
    const info = cfg.inspect(key);
    return {
      value: cfg.get(key),
      userSet: info?.globalValue !== undefined,
      overridden: info?.workspaceValue !== undefined || info?.workspaceFolderValue !== undefined,
    };
  }

  async write(key: string, value: unknown): Promise<void> {
    try {
      await vscode.workspace.getConfiguration().update(key, value, vscode.ConfigurationTarget.Global);
    } catch (err) {
      // VS Code's "... is not a registered configuration": say the cause (the installed J.O.B.S is older than this build), not a generic refusal.
      if (NOT_REGISTERED_ERROR.test(err instanceof Error ? err.message : String(err))) throw new Error(notRegisteredText(key, this.installedVersion));
      throw err;
    }
  }
}

let activePanel: vscode.WebviewPanel | undefined;

const EXPOSE_COMMANDS: Record<string, string> = { expose: 'jobs.exposeMechanism', open: 'jobs.openExposedFolder', mechanism: 'jobs.openMechanism' };
function exposeCommandFor(message: unknown): string | undefined {
  const m = message as { type?: unknown; op?: unknown } | null;
  return m && m.type === 'expose' && typeof m.op === 'string' ? EXPOSE_COMMANDS[m.op] : undefined;
}

export async function openSettingsPanel(context: vscode.ExtensionContext, section?: string): Promise<void> {
  // `section` (e.g. "autonomy") scrolls the page to that part once it is shown.
  const reveal = (p: vscode.WebviewPanel): void => {
    if (section) setTimeout(() => void p.webview.postMessage({ type: 'reveal', id: section }), 150);
  };
  if (activePanel) {
    activePanel.reveal();
    reveal(activePanel);
    return;
  }
  // The Settings screen's own defs: the rows of Agents and Mechanism > Advanced are not handled here (as the Agents and Mechanism pages pass theirs).
  const defs = buildDefs(context.extension.packageJSON?.contributes?.configuration).filter((d) => screenOf(d.key) === 'settings');
  const store = new VsCodeSettingsStore();
  // The ignore lists show how many of the last-loaded pull requests and tickets they would hide.
  const extras: SettingsExtras = { ignorePreview: ignorePreviewFrom(new FileViewerCache(context.globalStorageUri.fsPath)), itsmTypes: knownItsmTypes() };
  // The ITSM filter's Test and saved filters read ServiceNow through the one client (the same sign-in as the cockpit).
  const snow = (): ReturnType<typeof vsCodeServiceNow> => vsCodeServiceNow(context, (line) => console.log(line));
  extras.itsm = {
    test: async (f) => (await testFilter(snow(), f)).text,
    testName: async (name) => {
      const q = await savedFilterQuery(snow(), name);
      return q.ok ? (await testFilter(snow(), q.query)).text : q.error;
    },
    saved: () => savedFilters(snow()),
  };
  const panel = vscode.window.createWebviewPanel('jobs.settings', 'J.O.B.S: Settings', vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
  });
  panel.webview.html = buildSettingsHtml(defs, store, uiOptionsFor(panel.webview), { exposed: isExposedNow(), live: isLiveNow(), localBuild: isLocalBuildVersion(EXTENSION_VERSION) }, extras);
  panel.webview.onDidReceiveMessage(async (message: unknown) => {
    // Expose Mechanism: the buttons next to the wizard button run the extension's own commands.
    const nav = navCommand(message); // the crumb and the cog: back to the queue, or the Configuration sheet
    if (nav) {
      void vscode.commands.executeCommand(nav.command, nav.arg);
      return;
    }
    const exposeCommand = exposeCommandFor(message);
    if (exposeCommand) {
      void vscode.commands.executeCommand(exposeCommand);
      return;
    }
    const answer = await handleSettingsMessage(defs, store, message, extras);
    if (answer?.type === 'openWizard') void vscode.commands.executeCommand('jobs.openWizard');
    else if (answer?.type === 'configureChat') void vscode.commands.executeCommand('jobs.configureInChat');
    else if (answer) void panel.webview.postMessage(answer);
  });
  // A change made elsewhere (the Settings editor, settings.json) refreshes the open page.
  const watch = vscode.workspace.onDidChangeConfiguration((e) => {
    for (const d of defs) {
      if (e.affectsConfiguration(d.key)) void panel.webview.postMessage({ type: 'row', key: d.key, html: renderRow(d, store.read(d.key), undefined, extras) });
    }
    if (e.affectsConfiguration('jobs.expose.enabled') || e.affectsConfiguration('jobs.expose.live')) void panel.webview.postMessage({ type: 'exposed', on: isExposedNow(), text: exposedMarkerText(isLocalBuildVersion(EXTENSION_VERSION), isLiveNow()) });
  });
  panel.onDidDispose(() => {
    watch.dispose();
    activePanel = undefined;
  });
  activePanel = panel;
  reveal(panel);
}

/** One call from extension.ts: the `J.O.B.S: Settings` command. */
export function registerSettings(context: vscode.ExtensionContext): void {
  registerConfigureChat(context);
  registerFlowChat(context);
  context.subscriptions.push(vscode.commands.registerCommand('jobs.openSettings', (arg?: { section?: string }) => void openSettingsPanel(context, typeof arg?.section === 'string' ? arg.section : undefined)));
}
