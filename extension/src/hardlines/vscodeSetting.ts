// Wires `jobs.rules.warn` to the hardlines registry (check.ts). The only `vscode` import of the module. Read per call, so a change applies at once.
// User/global level only (userLevel.ts): a workspace value is ignored with one trace line.

import * as vscode from 'vscode';
import { configureHardlines, reportHardlineSetting } from './check.js';
import { userLevelValue } from './userLevel.js';

const warned = new Set<string>();
const traceOnce = (line: string): void => {
  if (warned.has(line)) return;
  warned.add(line);
  console.log(line);
};

/** The user-level value of a setting that can loosen a rule (inspect(): a workspace or folder value is ignored, once, with a trace line). */
export function userLevelSetting<T>(section: string, key: string): T | undefined {
  return userLevelValue<T>(`${section}.${key}`, vscode.workspace.getConfiguration(section).inspect<T>(key), traceOnce);
}

export function wireHardlinesSetting(): void {
  configureHardlines({ warn: () => userLevelSetting<string[]>('jobs.rules', 'warn'), trace: (l) => console.log(l) });
  reportHardlineSetting();
}
