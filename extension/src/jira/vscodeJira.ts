// The VS Code side of the Jira client: the address from `jobs.jira.url` (else what the wizard saved), the token from SecretStorage,
// `http.proxy` for the network, and two commands:
//   jobs.jira.setToken  keep the Jira personal access token in SecretStorage
//   jobs.jira.whoami    test the connection: address, token, who Jira says you are, the project; names a web page as a wrong address or a proxy
// One client for the whole extension; a changed setting or secret resets it (live/reloadVscode.ts). Never imported by a test.

import * as vscode from 'vscode';
import { askPick } from '../cockpit/pageAskVscode.js';
import { contributeReload } from '../live/reloadVscode.js';
import type { JiraClient } from './client.js';
import { JIRA_PAT_SECRET_KEY, jiraHostSecretKey } from './credentials.js';
import { hostOf } from '../projects/projects.js';
import { createJiraClient } from './factory.js';
import { testJiraConnection, type ConnectionReport } from './connection.js';
import { readWizardJiraUrl } from './wizardUrl.js';
import { jiraContextSource } from '../research/jiraContext.js';
import { memoResearch } from '../research/jiraMemo.js';
import { registerJiraResearchSource } from '../research/registry.js';

let client: JiraClient | undefined;

/** The one Jira client for the whole extension. */
export function vsCodeJira(context: vscode.ExtensionContext, trace: (line: string) => void): JiraClient {
  if (client) return client;
  const storage = context.globalStorageUri.fsPath;
  const cfg = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('jobs');
  client = createJiraClient({
    url: () => cfg().get<string>('jira.url')?.trim() || readWizardJiraUrl(storage),
    user: () => cfg().get<string>('jira.user'),
    secrets: { get: async (key) => context.secrets.get(key) },
    proxySetting: () => vscode.workspace.getConfiguration('http').get<string>('proxy'),
    strictSsl: () => vscode.workspace.getConfiguration('http').get<boolean>('proxyStrictSSL'),
    trace,
  });
  contributeReload({ jira: client });
  // The pipeline, refine and Review research read the ticket's comments, links, sub-tasks and attachments through
  // this client. The memo lets the sources share one read of the same ticket.
  const research = memoResearch(client);
  registerJiraResearchSource(() => jiraContextSource(research));
  return client;
}

export function registerJiraCommands(context: vscode.ExtensionContext, jira: JiraClient): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.jira.setToken', async () => {
      // With several Jira addresses (jobs.projects), the token is for one of them.
      const instances = jira.instances();
      let key = JIRA_PAT_SECRET_KEY;
      let label = 'Jira';
      if (instances.length > 1) {
        const pick = await askPick(
          'J.O.B.S: which Jira is the token for?',
          instances.map((u, i) => {
            const item = { label: hostOf(u), description: i === 0 ? 'the Jira address (jobs.jira.url)' : u, key: i === 0 ? JIRA_PAT_SECRET_KEY : jiraHostSecretKey(hostOf(u)) };
            return { ...item, value: item };
          }),
        );
        if (!pick) return;
        key = pick.key;
        label = `Jira at ${pick.label}`;
      }
      const token = await vscode.window.showInputBox({
        title: `J.O.B.S: your ${label} personal access token`,
        prompt: 'Create it in Jira under your profile, Personal Access Tokens. It is kept in VS Code SecretStorage, never in settings or a file.',
        password: true,
        ignoreFocusOut: true,
      });
      if (!token?.trim()) return;
      await context.secrets.store(key, token.trim());
      jira.reset();
      void vscode.window.showInformationMessage(`J.O.B.S: the ${label} token is stored.`);
    }),
    vscode.commands.registerCommand('jobs.jira.whoami', async (): Promise<ConnectionReport> => {
      const report = await testJiraConnection(jira, vscode.workspace.getConfiguration('jobs').get<string>('jira.projectKey') ?? '');
      const line = report.steps.map((s) => `${s.ok ? 'OK' : 'FAILED'} ${s.label}: ${s.detail}`).join('\n');
      if (report.ok) void vscode.window.showInformationMessage(`J.O.B.S: Jira works. ${report.steps.find((s) => s.id === 'myself')?.detail ?? ''}`);
      else void vscode.window.showWarningMessage(`J.O.B.S: ${report.steps.find((s) => !s.ok)?.detail ?? 'Jira did not answer.'}`, { modal: false });
      console.log(`[jobs-jira] connection test\n${line}`);
      return report;
    }),
  );
}
