// `J.O.B.S: About` (stage U5). Says what J.O.B.S is and which build this is. The easter egg is exactly one line, and only here. Never
// imported by a test (needs `vscode`).

import * as vscode from 'vscode';
import { EASTER_EGG, EXPANSION, COCKPIT_NAME } from './name.js';
import { EXTENSION_VERSION } from '../version.js';

export function registerAbout(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.about', () => {
      void vscode.window.showInformationMessage(`${COCKPIT_NAME}: ${EXPANSION}. Version ${EXTENSION_VERSION}. One screen for the queue of what needs you, what is running and what you are watching, with each item's own chat beside it.`, { detail: EASTER_EGG, modal: false });
      return { name: COCKPIT_NAME, expansion: EXPANSION, version: EXTENSION_VERSION, egg: EASTER_EGG };
    }),
  );
}
