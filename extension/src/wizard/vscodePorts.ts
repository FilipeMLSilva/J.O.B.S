// The real `vscode`-backed ports. Mirrors vscodeLmModelProvider.ts: this is
// the one file in the wizard allowed to import `vscode` for these
// concerns, kept out of every pure step module so they stay unit-testable
// without an extension host. Never imported by a *.test.ts file.

import * as os from 'node:os';
import { isEffectiveInstructionsDir, userPromptsDirFor } from './globalInstructionsStep.js';
import * as vscode from 'vscode';
import { aiTurn } from '../pace/ai.js';
import { selectConcreteModel } from '../modelSelection.js';
import { atlassianOptionsFrom, type AtlassianConnectOptions } from './mcpStages.js';
import type { CopilotChatDetector, CopilotModelInfo, CopilotPort, InstructionsConfigPort, SecretVaultPort } from './ports.js';

export const detectCopilotChat: CopilotChatDetector = async () => {
  const ext = vscode.extensions.getExtension('github.copilot-chat');
  if (!ext) {
    return false;
  }
  if (!ext.isActive) {
    try {
      await ext.activate();
    } catch {
      return false;
    }
  }
  return true;
};

export class VsCodeCopilotPort implements CopilotPort {
  async listModels(): Promise<CopilotModelInfo[]> {
    const models = await vscode.lm.selectChatModels({ vendor: 'copilot' });
    return models.map((m) => ({ id: m.id, name: m.name, family: m.family, version: m.version }));
  }

  async testRequest(prompt: string): Promise<{ text: string; latencyMs: number }> {
    const model = (await selectConcreteModel())?.model;
    if (!model) {
      throw new Error('no Copilot chat model is available (vscode.lm.selectChatModels returned none)');
    }
    const started = Date.now();
    const messages = [vscode.LanguageModelChatMessage.User(prompt)];
    const cancellation = new vscode.CancellationTokenSource();
    try {
      const text = await aiTurn(async () => {
        const response = await model.sendRequest(messages, {}, cancellation.token);
        let all = '';
        for await (const fragment of response.text) all += fragment;
        return all;
      });
      return { text, latencyMs: Date.now() - started };
    } finally {
      cancellation.dispose();
    }
  }
}

/** VS Code's own default (the folder "Chat: New Instructions File" writes
 * to when `chat.instructionsFilesLocations` names none): the current
 * profile's global storage `prompts` directory. */
export class VsCodeInstructionsConfigPort implements InstructionsConfigPort {
  constructor(private readonly globalStorageDir: string) {}

  async getInstructionsFilesLocations(): Promise<Record<string, boolean> | undefined> {
    return vscode.workspace.getConfiguration('chat').get<Record<string, boolean>>('instructionsFilesLocations');
  }

  homeDir(): string {
    return os.homedir();
  }

  async getDefaultPromptsDir(): Promise<string> {
    return userPromptsDirFor(this.globalStorageDir);
  }

  async isLocationActive(dir: string): Promise<boolean> {
    return isEffectiveInstructionsDir(this, dir);
  }
}

let secretStorage: vscode.SecretStorage | undefined;

/** Called once from `activate`: where entered secrets are kept. Without it the
 * port still works, it just asks every time and keeps nothing. */
export function setSecretStorage(storage: vscode.SecretStorage): void {
  secretStorage = storage;
}

const storageKey = (promptId: string): string => `jobs.secret.${promptId}`;

/** The password box plus VS Code's SecretStorage (kept by the OS keychain). The
 * value is never written to a file and never sent to a webview. */
export class VsCodeSecretInputPort implements SecretVaultPort {
  /** Only used when no SecretStorage is wired: the last box's value, so one call still works. */
  private lastEntered: string | undefined;

  async has(promptId: string): Promise<boolean> {
    return (await secretStorage?.get(storageKey(promptId))) !== undefined;
  }

  async capture(promptId: string, description: string): Promise<boolean> {
    const value = await vscode.window.showInputBox({
      title: description,
      password: true,
      ignoreFocusOut: true,
      prompt: "Kept in VS Code's secret storage on this machine (where J.O.B.S's own client reads it), never in a file, a setting or a log",
    });
    if (value === undefined || value.length === 0) {
      return false;
    }
    await secretStorage?.store(storageKey(promptId), value);
    this.lastEntered = value;
    return true;
  }

  async clear(promptId: string): Promise<void> {
    await secretStorage?.delete(storageKey(promptId));
    this.lastEntered = undefined;
  }

  async getSecret(promptId: string, description: string): Promise<string> {
    const stored = await secretStorage?.get(storageKey(promptId));
    if (stored !== undefined) {
      return stored;
    }
    if (!(await this.capture(promptId, description)) || this.lastEntered === undefined) {
      throw new Error(`no value entered for ${promptId}`);
    }
    return this.lastEntered;
  }
}

/** The `jobs.atlassian.*` settings (connect time limits, package index), read fresh at each connect. */
export function vscodeAtlassianOptions(): AtlassianConnectOptions {
  const config = vscode.workspace.getConfiguration();
  return atlassianOptionsFrom((key) => config.get(key));
}
