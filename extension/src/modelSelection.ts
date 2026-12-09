// The `vscode` side of modelChoice.ts: one place that picks a Copilot model for
// every `vscode.lm` caller that has no chat picker of its own (the wizard's
// Copilot test, and the routed provider's "your own pick" case: models/register.ts). Never imported by a test.

import * as vscode from 'vscode';
import { pickConcrete, type ChoiceSource } from './modelChoice.js';

const LAST_MODEL_KEY = 'jobs.chat.lastModelId';
let memory: vscode.Memento | undefined;

export function setModelMemory(m: vscode.Memento): void {
  memory = m;
}

export function rememberModel(id: string): void {
  void memory?.update(LAST_MODEL_KEY, id);
}

export async function selectConcreteModel(): Promise<{ model: vscode.LanguageModelChat; source: ChoiceSource } | undefined> {
  const models = await vscode.lm.selectChatModels({ vendor: 'copilot' });
  const configured = vscode.workspace.getConfiguration('jobs').get<string>('chat.model', '').trim();
  return pickConcrete(models, { configured, remembered: memory?.get<string>(LAST_MODEL_KEY) });
}
