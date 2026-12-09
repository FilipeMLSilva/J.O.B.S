// `J.O.B.S: Mechanism view`: a webview that shows what the mechanism is right now,
// from the exposed files when exposed and from the built-in definitions otherwise.
// Wiring only (never imported by a test; the logic is model.ts and the page is html.ts).

import * as os from 'node:os';
import * as vscode from 'vscode';
import { navCommand } from '../ui/chrome.js';
import { isLocalBuildVersion, type ExposeSidecar } from '../expose/core.js';
import { isLiveNow } from '../expose/index.js';
import { fontFolderUri, uiOptionsFor } from '../ui/assets.js';
import { isAutonomous, skipState } from '../autonomy/state.js';
import { getModelServices } from '../models/register.js';
import { modelsStatus } from '../models/status.js';
import { getRosterRuntime } from '../roster/state.js';
import { handleReprobe, handleSettingsMessage } from '../wizard/settingsCore.js';
import { probeCopilotModels } from '../wizard/modelChoices.js';
import { VsCodeCopilotPort } from '../wizard/vscodePorts.js';
import { renderRow, type SettingsExtras } from '../wizard/settingsHtml.js';
import { buildDefs, mechanismAdvancedDefs, type SettingDef } from '../wizard/settingsModel.js';
import type { VsCodeSettingsStore } from '../wizard/settingsPanel.js';
import { buildMechanismHtml } from './html.js';
import { createQueue, OwnWrites, recordingStore } from './writeQueue.js';
import { deriveMechanismView, type LocalBuildInfo, type MechanismData } from './model.js';

let active: vscode.WebviewPanel | undefined;
let activeAdv: AdvancedPorts | undefined;

/** What the Advanced section needs: the screen's own defs (never the raw ones: the screen's group and titles), the store and the model list. */
interface AdvancedPorts {
  defs: readonly SettingDef[];
  store: VsCodeSettingsStore;
  extras: SettingsExtras;
}

/** The local-build record, when the running J.O.B.S is the very build that record names. */
async function localBuildOf(sidecar: ExposeSidecar, data: MechanismData, version: string): Promise<LocalBuildInfo | undefined> {
  if (!data.exposed || !data.root || !isLocalBuildVersion(version)) return undefined;
  const st = await sidecar.request<{ source?: { localBuild?: { localVersion?: string; patchSha256?: string } | null } }>('expose/status', { home: os.homedir(), root: data.root });
  const lb = st.source?.localBuild;
  return lb?.localVersion === version ? { ...(lb.patchSha256 ? { patchSha256: lb.patchSha256 } : {}) } : undefined;
}

async function render(panel: vscode.WebviewPanel, sidecar: ExposeSidecar, version: string, adv: AdvancedPorts): Promise<void> {
  try {
    const data = { ...(await sidecar.request<MechanismData>('expose/mechanism', {})), live: isLiveNow() };
    await getModelServices()?.probe().catch(() => undefined); // Stage I: the roles' resolved ids are as fresh as the view
    const local = await localBuildOf(sidecar, data, version);
    panel.webview.html = buildMechanismHtml(deriveMechanismView(data, local, { autonomous: isAutonomous(), skips: skipState(), allowPushAndPr: vscode.workspace.getConfiguration('jobs.dev').get<boolean>('allowPushAndPrWithoutAsking', false) === true, decisions: skipState().decisions }, modelsStatus(), { rows: getRosterRuntime()?.rows() ?? [], blanketOn: getRosterRuntime()?.blanketOn() ?? false }), uiOptionsFor(panel.webview), adv);
  } catch (err) {
    void vscode.window.showWarningMessage(`J.O.B.S: could not read the mechanism: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function registerMechanismView(context: vscode.ExtensionContext, sidecar: ExposeSidecar): void {
  const version = String(context.extension.packageJSON?.version ?? '0.0.0');
  const extras: SettingsExtras = {};
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.openMechanism', async () => {
      if (active) {
        active.reveal();
        if (activeAdv) await render(active, sidecar, version, activeAdv);
        return;
      }
      // Lazy: settingsPanel imports expose/index, which imports this file (a require cycle otherwise).
      let adv: AdvancedPorts;
      let port: VsCodeCopilotPort;
      const own = new OwnWrites();
      try {
        const { VsCodeSettingsStore: Store } = await import('../wizard/settingsPanel.js');
        const store = recordingStore(new Store(), own);
        port = new VsCodeCopilotPort();
        extras.copilotModels = await probeCopilotModels(port);
        const raced = active as vscode.WebviewPanel | undefined; // another open finished while the probe ran
        if (raced) {
          raced.reveal();
          return;
        }
        adv = { defs: mechanismAdvancedDefs(buildDefs(context.extension.packageJSON?.contributes?.configuration)), store, extras };
      } catch (err) {
        void vscode.window.showWarningMessage(`J.O.B.S: could not open the mechanism: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      const store = adv.store;
      activeAdv = adv;
      const fonts = fontFolderUri();
      const panel = vscode.window.createWebviewPanel('jobs.mechanism', 'J.O.B.S: Mechanism', vscode.ViewColumn.Active, {
        enableScripts: true,
        localResourceRoots: fonts ? [fonts] : [],
      });
      active = panel;
      // One write queue for the page: an edit runs after the one before it, a failed one does not stop the next (as the Agents screen does).
      const queue = createQueue();
      const exposeKeys = adv.defs.map((d) => d.key).filter((k) => k.startsWith('jobs.expose.'));
      const watch = vscode.workspace.onDidChangeConfiguration((e) => {
        // After the sidecar has reloaded the folder. Only for a change from outside (settings.json, another window): the page's own edit already shows in its row.
        if (own.anyOutside(exposeKeys.filter((k) => e.affectsConfiguration(k)))) setTimeout(() => void render(panel, sidecar, version, adv), 500);
        for (const d of adv.defs) if (e.affectsConfiguration(d.key)) void panel.webview.postMessage({ type: 'row', key: d.key, html: renderRow(d, store.read(d.key), undefined, extras) });
      });
      const reprobe = (): void => {
        void queue(() => handleReprobe(adv.defs, store, extras, () => probeCopilotModels(port)))
          .then((answers) => {
            for (const a of answers) void panel.webview.postMessage(a);
          })
          .catch((err: unknown) => void panel.webview.postMessage({ type: 'reprobe', text: `Could not probe the Copilot models: ${err instanceof Error ? err.message : String(err)}` }));
      };
      const modelsWatch = vscode.lm.onDidChangeChatModels(reprobe);
      panel.onDidDispose(() => {
        watch.dispose();
        modelsWatch.dispose();
        active = undefined;
        activeAdv = undefined;
      });
      panel.webview.onDidReceiveMessage((m: unknown) => {
        const nav = navCommand(m); // the crumb and the cog
        if (nav) {
          void vscode.commands.executeCommand(nav.command, nav.arg);
          return;
        }
        const msg = m as { type?: string; id?: string; key?: unknown } | null;
        if (msg?.type === 'action' && msg.id === 'folder') {
          void vscode.commands.executeCommand('jobs.openExposedFolder');
          return;
        }
        if (msg?.type === 'reprobe') {
          reprobe();
          return;
        }
        // The row edits, resets and previews of the Advanced section: over the screen's own defs.
        void queue(() => handleSettingsMessage(adv.defs, store, m, extras))
          .then((answer) => {
            if (answer && answer.type !== 'openWizard') void panel.webview.postMessage(answer);
          })
          .catch((err: unknown) => {
            const text = err instanceof Error ? err.message : String(err);
            const def = typeof msg?.key === 'string' ? adv.defs.find((d) => d.key === msg.key) : undefined;
            if (def) void panel.webview.postMessage({ type: 'row', key: def.key, html: renderRow(def, store.read(def.key), { error: text }, extras) });
            else void vscode.window.showWarningMessage(`J.O.B.S: could not save the setting: ${text}`);
          });
      });
      await render(panel, sidecar, version, adv);
    }),
  );
}
