// Production wiring for the wizard's webview panel: builds a `WizardEngine`
// from the real (vscode/Node-backed) ports and relays a small postMessage
// protocol between it and webviewHtml.ts's page. Never imported by a test —
// same split as bridge.ts.

import { createConfluenceClient } from '../confluence/factory.js';
import { createJiraClient } from '../jira/factory.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { readContextMaxChars } from '../live/settings.js';
import { sidecarRoleAsk } from '../models/ask.js';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { navCommand } from '../ui/chrome.js';
import { askButtons } from '../cockpit/pageAskVscode.js';
import { VsCodeSettingsStore } from './settingsPanel.js';
import { WizardEngine, type WizardPaths } from './engine.js';
import { NodeCommandRunner, NodeFsPort } from './nodePorts.js';
import { instructionsFilePathFor, userPromptsDirFor } from './globalInstructionsStep.js';
import { VsCodeCopilotPort, VsCodeInstructionsConfigPort, VsCodeSecretInputPort, detectCopilotChat, vscodeAtlassianOptions } from './vscodePorts.js';
import { SidecarHealthAuditPort, SidecarProbePromptPort, type WizardSidecar } from './sidecarPorts.js';
import { uiOptionsFor } from '../ui/assets.js';
import { buildWizardHtml } from './webviewHtml.js';
import { WizardController } from './wizardController.js';
import { buildWizardView } from './wizardModel.js';
import { chatSwitcher, chatSwitchTarget } from '../chats/switchVscode.js';
import { setSetupHub } from './setupHub.js';
import { itsmTestRead } from '../itsm/testRead.js';
import { signInToServiceNow, signOutOfServiceNow, snowSignedIn, vsCodeServiceNow } from '../servicenow/vscodeServiceNow.js';
import { getBudgetHub } from '../budget/hub.js';
import { portalReadResult } from './budgetStep.js';
import { portalDiscoverer } from '../budget/portalDiscovery.js';
import { vsCodeAwsWizardPort } from '../aws/vscodeAws.js';
import type { HandoverPorts } from './handover.js';
import { agentForMode } from '../chats/agents.js';
import { currentMode } from '../mode/statusBar.js';
import { NESTED_SUBAGENTS_SETTING } from './nestedSubagentsStep.js';
import { STEP_SETTINGS } from './guidedSteps.js';
import { configuratorDeps } from '../lmtools/configWire.js';
import { buildDefs } from './settingsModel.js';

/** Stage G: the Setup chat is opened once per window; a click after that brings it to the front (even before the agent has called a tool and been recorded).
 * That "not recorded yet" grace lasts a short while only, and an
 * archived or lost chat ends it, so the next click opens a new chat with the setup message. */
let setupChatOpenedAt = 0;
const SETUP_UNRECORDED_GRACE_MS = 2 * 60_000;

function setupChatPorts(): HandoverPorts {
  const exec = (command: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(vscode.commands.executeCommand(command, ...args));
  const target = (): 'chat-view' | 'side-editor' => chatSwitchTarget();
  return {
    modeAgent: () => agentForMode(currentMode()),
    focus: async (title) => {
      const sw = chatSwitcher();
      const r = sw ? await sw.focus(title, { focusOnly: true, target: target() }) : undefined;
      if (r?.ok) return true;
      if (r && (r.how === 'failed' || /archived/i.test(r.message ?? ''))) setupChatOpenedAt = 0;
      if (!setupChatOpenedAt || Date.now() - setupChatOpenedAt > SETUP_UNRECORDED_GRACE_MS) return false;
      await exec('workbench.action.chat.open'); // the chat we opened is not recorded yet: reveal the chat panel, send nothing
      return true;
    },
    submit: async (query, agent) => void (await exec('workbench.action.chat.open', { mode: agent, query, isPartialQuery: false })),
    open: async (title, agent, query) => {
      chatSwitcher()?.expect(title);
      try {
        await exec('workbench.action.chat.newChat');
        await new Promise((r) => setTimeout(r, 300));
        await exec('workbench.action.chat.open', { query: `/rename ${title}` }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 400));
        await exec('workbench.action.chat.open', { mode: agent, query, isPartialQuery: false });
        setupChatOpenedAt = Date.now();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    fallback: async (query, reason) => {
      await vscode.env.clipboard.writeText(query);
      void vscode.window.showWarningMessage(`J.O.B.S could not open the Agentic Setup Wizard chat (${reason}). The setup message is on your clipboard: paste it into a new chat with the J.O.B.S Configuration agent.`);
    },
    trace: (line) => console.log(line),
  };
}

let activePanel: vscode.WebviewPanel | undefined;

function buildEngine(context: vscode.ExtensionContext, getSidecar: () => WizardSidecar | undefined, vault: VsCodeSecretInputPort, fs: NodeFsPort): { engine: WizardEngine; paths: WizardPaths } {
  const storageDir = context.globalStorageUri.fsPath;
  const paths: WizardPaths = {
    mcpConfigPath: path.join(storageDir, 'mcp.json'),
    // The same function the write and the verify use, so the scan looks where the file is written.
    scanInstructionsHintPath: instructionsFilePathFor(userPromptsDirFor(storageDir)),
    modeSettingsPath: path.join(storageDir, 'mode.json'),
    memorySettingsPath: path.join(storageDir, 'memory.json'),
  };

  const engine = new WizardEngine(
    {
      runner: new NodeCommandRunner(),
      fs,
      detectCopilotChat,
      copilot: new VsCodeCopilotPort(),
      probePrompt: new SidecarProbePromptPort(getSidecar),
      instructionsConfig: new VsCodeInstructionsConfigPort(storageDir),
      atlassian: vscodeAtlassianOptions,
      jira: (url, token) =>
        createJiraClient({
          env: { ...process.env, JOBS_JIRA_PAT: token },
          url: () => url,
          proxySetting: () => vscode.workspace.getConfiguration('http').get<string>('proxy'),
          strictSsl: () => vscode.workspace.getConfiguration('http').get<boolean>('proxyStrictSSL'),
        }),
      confluence: (url, token) =>
        createConfluenceClient({
          env: { ...process.env, JOBS_CONFLUENCE_PAT: token },
          url: () => url,
          email: () => vscode.workspace.getConfiguration('jobs').get<string>('confluence.email'),
          proxySetting: () => vscode.workspace.getConfiguration('http').get<string>('proxy'),
          strictSsl: () => vscode.workspace.getConfiguration('http').get<boolean>('proxyStrictSSL'),
        }),
      secrets: vault,
      // The AI-driven setup: the editor's folders and settings for the inspection, and the light model that only picks between candidates.
      setup: {
        folders: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
        // Every routed repository's checkout is inspected too (its checks, E2E included, are proposed)
        repos: () => (vscode.workspace.getConfiguration('jobs').get<{ path?: string }[]>('routing.repos') ?? []).map((r) => r.path).filter((x): x is string => typeof x === 'string' && x.trim() !== ''),
        setting: (key) => vscode.workspace.getConfiguration('jobs').get(key),
        env: (name) => process.env[name],
        picker: {
          ask: async (vars) => {
            const sidecar = getSidecar();
            if (!sidecar) return { ok: false, message: 'the sidecar has not started' };
            const a = await sidecarRoleAsk(sidecar, { storagePath: storageDir, budget: () => vsCodeBudgetSettings.read(), maxContextChars: readContextMaxChars }).ask('setup-propose', vars, { maxValueChars: 3000 });
            return a.ok ? { ok: true, text: a.text } : { ok: false, message: a.message };
          },
        },
        report: async () => {
          await getSidecar()?.request('viewers/breakage', { storagePath: storageDir, action: 'setup-propose', stage: 'scan' });
        },
      },
      health: new SidecarHealthAuditPort(getSidecar, storageDir, () =>
        (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      ),
    },
    paths,
  );
  return { engine, paths };
}

/** `onSetupCompleted` fires when the Verify step passes (first-run tracking). */
export function openWizardPanel(
  context: vscode.ExtensionContext,
  getSidecar: () => WizardSidecar | undefined,
  onSetupCompleted?: () => void,
): void {
  if (activePanel) {
    activePanel.reveal();
    return;
  }

  const panel = vscode.window.createWebviewPanel('jobs.wizard', 'J.O.B.S: Setup Wizard', vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
  });
  const vault = new VsCodeSecretInputPort();
  const fs = new NodeFsPort();
  const { engine, paths } = buildEngine(context, getSidecar, vault, fs);
  const settings = new VsCodeSettingsStore();
  // M7: the "I notice" cards read the same repositories and memory the chat tools do (configWire builds the ports once for both).
  const noticePorts = configuratorDeps(context).config.notice;
  const controller = new WizardController({
    engine,
    vault,
    fs,
    paths,
    settings,
    onSetupCompleted,
    scanTesting: () => void vscode.commands.executeCommand('jobs.testing.scan'),
    ...(noticePorts
      ? {
          notices: {
            notice: noticePorts,
            store: settings,
            defs: () => buildDefs(context.extension.packageJSON?.contributes?.configuration),
            // The modal shows the exact write; only the Save button approves it.
            confirm: async (title: string, lines: string[]) => (await askButtons(title, ['Save'], { detail: lines.join('\n') })) === 'Save',
            addByHand: async (request: string) => void (await vscode.commands.executeCommand('jobs.configureInChat', { request })),
            trace: (line: string) => console.log(line),
          },
        }
      : {}),
    guided: true,
    chat: setupChatPorts(),
    // B2c: the ITSM step signs in and reads through the one ServiceNow client of the extension.
    itsm: {
      // Signed in = a session is kept; the sign-in opens ServiceNow in VS Code's browser and the person signs in there.
      signedIn: () => snowSignedIn(context),
      signIn: () => signInToServiceNow(vsCodeServiceNow(context, (line) => console.log(line))),
      forget: () => signOutOfServiceNow(context, vsCodeServiceNow(context, (line) => console.log(line))),
      testRead: () => {
        const cfg = vscode.workspace.getConfiguration('jobs.itsm');
        return itsmTestRead(vsCodeServiceNow(context, (line) => console.log(line)), { filter: cfg.get<string>('filter'), name: cfg.get<string>('filterName') });
      },
    },
    // The Budget portal step runs the budget commands (sign-in, refresh) and reads the hub's answer.
    budget: {
      signIn: async () => {
        await vscode.commands.executeCommand('jobs.budget.portalSignIn');
      },
      testRead: async () => {
        await vscode.commands.executeCommand('jobs.budget.refreshPortal');
        return portalReadResult(getBudgetHub()?.source);
      },
      // "Find my budget" (budget/portalDiscovery.ts, set by the budget hub).
      discover: async (link) => {
        const find = portalDiscoverer();
        return find ? find(link) : { found: false, opened: false, signedIn: false, problem: 'The budget is not available in this window yet. Try again in a moment.' };
      },
    },
    // The AWS step looks for the person's AWS CLI and proves a profile with it (sts get-caller-identity).
    aws: vsCodeAwsWizardPort(),
    host: {
      post: (m) => void panel.webview.postMessage(m),
      openLink: (url) => void vscode.env.openExternal(vscode.Uri.parse(url)),
      runInTerminal: (name, command) => {
        const t = vscode.window.createTerminal(name);
        t.show();
        t.sendText(command);
      },
      installCopilotChat: async () => {
        await vscode.commands.executeCommand('workbench.extensions.installExtension', 'GitHub.copilot-chat');
      },
      openSettings: () => void vscode.commands.executeCommand('jobs.openSettings'),
    },
  });
  panel.webview.html = buildWizardHtml(uiOptionsFor(panel.webview), buildWizardView(controller.snapshot()));
  panel.webview.onDidReceiveMessage((message: unknown) => {
    const nav = navCommand(message); // the crumb and the cog: back to the queue, or the Configuration sheet
    if (nav) {
      void vscode.commands.executeCommand(nav.command, nav.arg);
      return;
    }
    const m = message as { type?: unknown; control?: unknown } | null;
    if (m && m.type === 'control' && m.control === 'exposeMechanism') {
      void vscode.commands.executeCommand('jobs.exposeMechanism'); // Expose Mechanism, the wizard's last button
      return;
    }
    void controller.handle(message);
  });
  setSetupHub({
    verify: (step) => controller.verifyStepForAgent(step),
    guideline: () => controller.guideline(),
    instructions: () => controller.writeInstructionsForAgent(),
    setMode: (m) => controller.setModeForAgent(m),
    skip: async (step) => controller.skipForAgent(step),
    progress: () => controller.progressForAgent(),
    setChatPermissions: (c) => controller.setChatPermissions(c),
    setNestedSubagents: () => controller.setNestedSubagents(),
    findBudget: (link) => controller.findBudgetForAgent(link),
    setMemory: (m) => controller.setMemoryForAgent(m),
    memory: () => controller.memoryForAgent(),
  });
  // The guided steps move as the Setup agent works: a saved setting, a stored token or a sign-in redraws them from real state, and the
  // sub-step each changed setting belongs to (guidedSteps.ts stepsOfSetting) gets its check by itself.
  const refresh = (changed: readonly string[] = []): void => void controller.refreshFromOutside(changed);
  const watchers = [
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jobs') || e.affectsConfiguration('chat.permissions.default') || e.affectsConfiguration(NESTED_SUBAGENTS_SETTING)) refresh(STEP_SETTINGS.filter((k) => e.affectsConfiguration(k)));
    }),
    context.secrets.onDidChange(() => refresh()),
  ];
  panel.onDidDispose(() => {
    for (const w of watchers) w.dispose();
    setSetupHub(undefined);
    activePanel = undefined;
  });

  activePanel = panel;
}
