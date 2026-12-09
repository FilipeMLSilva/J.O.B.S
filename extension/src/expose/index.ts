// Production wiring for Expose Mechanism (never imported by a test; the logic is core.ts).
// Commands: `J.O.B.S: Expose Mechanism`, `Open exposed folder`, `Export my edits for source`,
// `Diff my source edits`, `Rebuild from exposed source` (source.ts)
// and `J.O.B.S: Mechanism view`. There is no reset command: the way back is a reinstall
// (see core.ts). On activation, and again whenever the sidecar (re)starts, the exposed
// folder is upgraded if the VSIX version changed (backup first) and loaded into the sidecar.
// The old command ids (`jobs.exposeLegacy`, `jobs.resetExpose`) stay registered as aliases so
// nothing that called them breaks; the alias for the removed reset says it is gone.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DEFAULT_PATH, ExposeEngine, resolveRoot, type ExposeHost, type ExposeSidecar, type RouteSeed } from './core.js';
import { readRouting } from '../live/settings.js';
import { clearUninstallMarker, hasExposedMarker, hasUninstallMarker, setExposedMarker } from './marker.js';
import { knownForPatch, SourceEngine, type SourceHost } from './source.js';
import { sidecarRoleAsk } from '../models/ask.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { realBuildPorts, realLivePorts } from './nodePorts.js';
import { LiveEngine, type LiveHost } from './live.js';
import { setLiveBinaryProvider } from './liveBinary.js';
import { TunablesLoader } from './tunables.js';
import { RegistryTunables } from './registryTunables.js';
import { registerMechanismView } from '../mechanism/panel.js';
import { getRosterRuntime } from '../roster/state.js';
import { askButtons, askText } from '../cockpit/pageAskVscode.js';
import type { SidecarState } from '../sidecarManager.js';

type ManagedSidecar = ExposeSidecar & {
  onStateChanged(listener: (state: SidecarState) => void): void;
  hotRestart(): Promise<void>;
  ownsProcess(): boolean;
};

function vsCodeHost(context: vscode.ExtensionContext): ExposeHost {
  const cfg = () => vscode.workspace.getConfiguration('jobs.expose');
  return {
    homeDir: () => os.homedir(),
    extensionVersion: () => String(context.extension.packageJSON?.version ?? '0.0.0'),
    enabled: () => cfg().get<boolean>('enabled', false),
    configuredPath: () => cfg().get<string>('path', '~/.copilot/jobs'),
    setEnabled: async (value) => {
      await cfg().update('enabled', value, vscode.ConfigurationTarget.Global);
    },
    exposedMarker: hasExposedMarker,
    setExposedMarker,
    sourceDir: () => {
      const dir = path.join(context.extensionPath, 'source');
      return fs.existsSync(dir) ? dir : undefined;
    },
    reloadWindow: async () => {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    },
    openUserSettings: async () => {
      await vscode.commands.executeCommand('workbench.action.openSettingsJson');
    },
    routeSeed: (): RouteSeed | undefined => {
      const r = readRouting();
      return r.repos.length > 0 ? { repos: r.repos, ...(r.defaultRepo ? { defaultRepo: r.defaultRepo } : {}) } : undefined;
    },
    // A message with buttons is J.O.B.S's own question
    // (in the cockpit when it shows; else the same notification as before); a plain message stays a notification.
    info: async (message, ...buttons) => (buttons.length ? askButtons(message, buttons, { toast: true }) : vscode.window.showInformationMessage(message)),
    warn: async (message, ...buttons) => (buttons.length ? askButtons(message, buttons, { toast: true, warn: true }) : vscode.window.showWarningMessage(message)),
    modal: async (message, detail, buttons) => {
      // The first button is the safe one: it is the card's Cancel (and the modal's close); the others are the answers. No answer is undefined.
      const [, ...rest] = buttons;
      return askButtons(message, rest, { detail });
    },
    hasUninstallMarker,
    clearUninstallMarker,
    reveal: async (path) => {
      await vscode.env.openExternal(vscode.Uri.file(path));
    },
    openFile: async (path) => {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(path)));
    },
    openMarkdown: async (text) => {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'markdown', content: text }));
    },
    log: (message) => console.log(message),
    liveActive: () => liveEngine?.isLive() ?? false,
    integratedAgents: () => getRosterRuntime()?.integrated() ?? [],
    liftBlanket: async () => {
      await getRosterRuntime()?.liftBlanket();
    },
    reapplyBlanket: async () => {
      await getRosterRuntime()?.reapplyBlanket();
    },
  };
}

/** Resolves when the first-ready Expose work (version check, after-reinstall un-expose, live sync) has finished. The blanket waits for it. */
let activation: Promise<unknown> = Promise.resolve();
export function whenExposeSettled(): Promise<unknown> {
  return activation.catch(() => undefined);
}

/** The live engine of this window (set by `registerExpose`); the Expose engine tells the sidecar whether it runs live. */
let liveEngine: LiveEngine | undefined;

/** Is the exposed source what runs right now (live mode on, built, watching)? Settings and Home ask this for their mark. */
export function isLiveNow(): boolean {
  return liveEngine?.isLive() ?? false;
}

function liveHost(context: vscode.ExtensionContext, base: ExposeHost, channel: vscode.OutputChannel): LiveHost {
  const cfg = () => vscode.workspace.getConfiguration('jobs.expose');
  return {
    homeDir: base.homeDir,
    configuredPath: base.configuredPath,
    platform: () => process.platform,
    now: () => new Date(),
    reportsDir: () => path.join(context.globalStorageUri.fsPath, 'incident-reports'),
    liveSetting: () => cfg().get<boolean>('live', true),
    setLiveSetting: async (on) => {
      await cfg().update('live', on, vscode.ConfigurationTarget.Global);
    },
    exposedMarker: hasExposedMarker,
    hasUninstallMarker,
    info: base.info,
    warn: base.warn,
    showOutput: () => channel.show(true),
    output: (line) => channel.appendLine(line),
    progress: (title, task) =>
      Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, (progress) => task((message) => progress.report({ message })))),
    reloadWindow: base.reloadWindow,
    openFile: base.openFile,
    status: () => undefined,
    log: base.log,
  };
}

function sourceHost(context: vscode.ExtensionContext, base: ExposeHost, channel: vscode.OutputChannel, sidecar?: { request<T = unknown>(method: string, params: unknown): Promise<T> }): SourceHost {
  return {
    homeDir: base.homeDir,
    configuredPath: base.configuredPath,
    extensionVersion: base.extensionVersion,
    platform: () => process.platform,
    arch: () => process.arch,
    reportsDir: () => path.join(context.globalStorageUri.fsPath, 'incident-reports'),
    now: () => new Date(),
    info: base.info,
    warn: base.warn,
    modal: base.modal,
    openFile: base.openFile,
    reveal: base.reveal,
    showOutput: () => channel.show(true),
    output: (line) => channel.appendLine(line),
    prompt: (title, hint) => askText(title, { ...(hint ? { prompt: hint } : {}) }),
    // Caveat 8: the patch note on the summary model (the `patch-note` prompt; budget and kill switch apply in the sidecar).
    ...(sidecar
      ? {
          writeNote: async (input: { title: string; changes: string }) => {
            const a = await sidecarRoleAsk(sidecar, { storagePath: context.globalStorageUri.fsPath, budget: () => vsCodeBudgetSettings.read() }).ask('patch-note', { TITLE_BLOCK: input.title || '(no title given)', CHANGES_BLOCK: input.changes }, { maxValueChars: 20_000 });
            return a.ok ? a.text : (channel.appendLine(`[jobs-expose] the summary model did not write the note: ${a.message}`), undefined);
          },
        }
      : {}),
    knownValues: () => {
      const routing = readRouting();
      const jobs = vscode.workspace.getConfiguration('jobs');
      return knownForPatch({
        repos: [routing.defaultRepo, ...routing.repos.map((r) => r.name)],
        urls: [jobs.get<string>('jira.url'), jobs.get<string>('github.host'), vscode.workspace.getConfiguration('github-enterprise').get<string>('uri')],
      });
    },
    installVsix: async (file) => {
      await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
    },
    reloadWindow: base.reloadWindow,
  };
}

/**
 * Is the mechanism exposed right now? The folder's `.exposed` marker is the truth; the setting still counts for a
 * folder exposed by an older J.O.B.S. Surfaces that show the exposed state (sidebar, Settings) should ask this
 * rather than read `jobs.expose.enabled`, which can lag when VS Code refused to write it.
 */
export function isExposedNow(): boolean {
  const cfg = vscode.workspace.getConfiguration('jobs.expose');
  const root = resolveRoot(cfg.get<string>('path', DEFAULT_PATH), os.homedir());
  return (root !== undefined && hasExposedMarker(root)) || cfg.get<boolean>('enabled', false);
}

export function registerExpose(context: vscode.ExtensionContext, sidecar: ManagedSidecar): ExposeEngine {
  const host = vsCodeHost(context);
  const engine = new ExposeEngine(host, sidecar);
  const source = new SourceEngine(sourceHost(context, host, vscode.window.createOutputChannel('J.O.B.S Rebuild'), sidecar), sidecar, realBuildPorts());
  // Expose goes live: the exposed source is what runs (sidecar from a build of it, extension bundle from its esbuild).
  const liveChannel = vscode.window.createOutputChannel('J.O.B.S Live');
  // Tunables: `tunables.json` in the exposed folder, applied the moment it is saved (live mode watches it).
  const registry = new RegistryTunables((values) => sidecar.request('tunables/set', { values }));
  const tunables = new TunablesLoader(registry, (m) => void vscode.window.showWarningMessage(m), (m) => liveChannel.appendLine(m));
  const applyTunables = () => {
    const root = resolveRoot(host.configuredPath(), host.homeDir());
    if (root && hasExposedMarker(root) && !hasUninstallMarker(root)) tunables.load(root);
    else tunables.reset();
    void registry.flush();
  };
  const live = new LiveEngine(liveHost(context, host, liveChannel), sidecar, realLivePorts(), {
    onApplied: () => engine.load().then(() => applyTunables()),
    onTunables: applyTunables,
  });
  liveEngine = live;
  setLiveBinaryProvider(() => (process.env.JOBS_CORE_BIN ? undefined : live.currentBinary()));
  context.subscriptions.push(liveChannel, { dispose: () => live.dispose() });
  registerMechanismView(context, sidecar);
  const guarded = (name: string, run: () => Promise<unknown>) => () => {
    run().catch((err: unknown) => {
      console.log(`[jobs-expose] ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
      void vscode.window.showWarningMessage(`J.O.B.S: ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.exposeMechanism', guarded('Expose Mechanism', async () => {
      if (await engine.expose()) await live.sync();
    })),
    vscode.commands.registerCommand('jobs.restorePreviousCopilot', guarded('Restore my previous .copilot setup', () => engine.offerRestore())),
    vscode.commands.registerCommand('jobs.toggleLiveMode', guarded('Toggle live mode', () => live.toggle())),
    vscode.commands.registerCommand('jobs.showLiveOutput', () => liveChannel.show(true)),
    // Old ids, kept so nothing that calls them breaks.
    vscode.commands.registerCommand('jobs.exposeLegacy', guarded('Expose Mechanism', () => engine.expose())),
    vscode.commands.registerCommand('jobs.resetExpose', () => {
      void vscode.window.showInformationMessage(
        'J.O.B.S: there is no reset any more. The exposed mechanism cannot be undone from inside J.O.B.S; the way back is to uninstall and reinstall J.O.B.S.',
      );
    }),
    vscode.commands.registerCommand('jobs.openExposedFolder', guarded('Open exposed folder', () => engine.openFolder())),
    vscode.commands.registerCommand('jobs.exportMyEdits', guarded('Export my edits', () => engine.exportEdits())),
    vscode.commands.registerCommand('jobs.diffSourceEdits', guarded('Diff my source edits', () => source.diffEdits())),
    vscode.commands.registerCommand('jobs.rebuildFromSource', guarded('Rebuild from exposed source', () => source.rebuild())),
    // Turning the setting on or off by hand (or changing the path) applies at once.
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jobs.expose.live') || e.affectsConfiguration('jobs.expose.path')) void live.sync().then(() => engine.load()).catch(() => undefined);
      else if (e.affectsConfiguration('jobs.expose')) void engine.load().catch(() => undefined);
    }),
  );
  // The sidecar keeps the loaded overrides in memory, so a restart needs a reload.
  let first = true;
  sidecar.onStateChanged((state) => {
    if (state !== 'ready') return;
    // The first ready: the version check, the after-reinstall un-expose, then live mode (so a reinstall's clean start comes first).
    const run = first ? engine.onActivate().then((r) => (applyTunables(), live.sync().then(() => r))) : engine.load();
    first = false;
    activation = run;
    run.catch((err: unknown) => console.log(`[jobs-expose] load failed: ${err instanceof Error ? err.message : String(err)}`));
  });
  return engine;
}
