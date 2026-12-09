// Production seam between the shared stylesheet and a real webview: where the
// bundled fonts are served from and what the CSP's `cspSource` is. Never
// imported by a test (it needs `vscode`); the builders take plain `UiOptions`.

import * as vscode from 'vscode';
import type { UiOptions } from './theme.js';

let extensionUri: vscode.Uri | undefined;

/** Called once from `activate`. */
export function setUiAssets(context: vscode.ExtensionContext): void {
  extensionUri = context.extensionUri;
}

export function fontFolderUri(): vscode.Uri | undefined {
  return extensionUri ? vscode.Uri.joinPath(extensionUri, 'media', 'fonts') : undefined;
}

/** Options for any webview of this extension. Without `setUiAssets` the page
 * simply falls back to the VS Code font. */
export function uiOptionsFor(webview: vscode.Webview): UiOptions {
  const fonts = fontFolderUri();
  return {
    cspSource: webview.cspSource,
    fontBase: fonts ? webview.asWebviewUri(fonts).toString() : undefined,
  };
}
