// The one AdHocNames of this window, over globalState. Never imported by a test (needs `vscode`); the logic is adhocNames.ts.

import type * as vscode from 'vscode';
import { AdHocNames } from './adhocNames.js';

let names: AdHocNames | undefined;

export function adhocNames(context: vscode.ExtensionContext): AdHocNames {
  names ??= new AdHocNames(context.globalState);
  return names;
}
