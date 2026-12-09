// The VS Code side of the Confluence client: the address from `jobs.confluence.url`, the token from SecretStorage, `http.proxy` for the network,
// writes only when `jobs.confluence.allowWrite` is true, and two commands (mirroring vscodeJira.ts):
//   jobs.confluence.setToken  keep the Confluence personal access token in SecretStorage
//   jobs.confluence.whoami    test the connection: address, token, who Confluence says you are, the configured spaces
// One client for the whole extension; a changed setting or secret resets it. Never imported by a test.

import * as vscode from 'vscode';
import { askPick } from '../cockpit/pageAskVscode.js';
import type { ConfluenceClient } from './client.js';
import { testConfluenceConnection, type ConnectionReport } from './connection.js';
import { CONFLUENCE_SECRET_KEY, confluenceHostSecretKey } from './credentials.js';
import { hostOf } from '../projects/projects.js';
import { contributeReload } from '../live/reloadVscode.js';
import { createConfluenceClient } from './factory.js';

let client: ConfluenceClient | undefined;

const cfg = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('jobs');
/** `jobs.confluence.spaces`: the space keys PO mode and the wizard look at. */
export const configuredSpaces = (): string[] => (cfg().get<string[]>('confluence.spaces') ?? []).map((s) => s.trim()).filter(Boolean);

/** The one Confluence client for the whole extension. */
export function vsCodeConfluence(context: vscode.ExtensionContext, trace: (line: string) => void): ConfluenceClient {
  if (client) return client;
  client = createConfluenceClient({
    url: () => cfg().get<string>('confluence.url')?.trim(),
    email: () => cfg().get<string>('confluence.email'),
    allowWrite: () => cfg().get<boolean>('confluence.allowWrite') === true,
    secrets: { get: async (key) => context.secrets.get(key) },
    proxySetting: () => vscode.workspace.getConfiguration('http').get<string>('proxy'),
    strictSsl: () => vscode.workspace.getConfiguration('http').get<boolean>('proxyStrictSSL'),
    trace,
  });
  contributeReload({ confluence: client });
  return client;
}

export function registerConfluenceCommands(context: vscode.ExtensionContext, confluence: ConfluenceClient): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.confluence.setToken', async () => {
      // With several Confluence addresses (jobs.projects), the token is for one of them.
      const instances = confluence.instances();
      let key = CONFLUENCE_SECRET_KEY;
      let label = 'Confluence';
      if (instances.length > 1) {
        const pick = await askPick(
          'J.O.B.S: which Confluence is the token for?',
          instances.map((u, i) => {
            const item = { label: hostOf(u), description: i === 0 ? 'the Confluence address (jobs.confluence.url)' : u, key: i === 0 ? CONFLUENCE_SECRET_KEY : confluenceHostSecretKey(hostOf(u)) };
            return { ...item, value: item };
          }),
        );
        if (!pick) return;
        key = pick.key;
        label = `Confluence at ${pick.label}`;
      }
      const token = await vscode.window.showInputBox({
        title: `J.O.B.S: your ${label} personal access token`,
        prompt: 'Create it in Confluence under your profile, Personal Access Tokens (Cloud: an API token, with your email in jobs.confluence.email). It is kept in VS Code SecretStorage, never in settings or a file.',
        password: true,
        ignoreFocusOut: true,
      });
      if (!token?.trim()) return;
      await context.secrets.store(key, token.trim());
      confluence.reset();
      void vscode.window.showInformationMessage(`J.O.B.S: the ${label} token is stored.`);
    }),
    vscode.commands.registerCommand('jobs.confluence.whoami', async (): Promise<ConnectionReport> => {
      const report = await testConfluenceConnection(confluence, configuredSpaces());
      const line = report.steps.map((s) => `${s.ok ? 'OK' : 'FAILED'} ${s.label}: ${s.detail}`).join('\n');
      if (report.ok) void vscode.window.showInformationMessage(`J.O.B.S: Confluence works. ${report.steps.find((s) => s.id === 'myself')?.detail ?? ''}`);
      else void vscode.window.showWarningMessage(`J.O.B.S: ${report.steps.find((s) => !s.ok)?.detail ?? 'Confluence did not answer.'}`, { modal: false });
      console.log(`[jobs-confluence] connection test\n${line}`);
      return report;
    }),
  );
}
