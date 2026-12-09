// `J.O.B.S: Record contracts` — runs the fixed read-only probe set (record.ts), scrubs it, shows the scrubbed file for
// review, and only then saves it to a file the person can carry home and drop into `contracts/`. Never imported by a
// test (same split as bridge.ts); the logic it drives is tested through record.ts / scrub.ts.

import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { askButtons, askText } from '../cockpit/pageAskVscode.js';
import { NodeCommandRunner, NodeFsPort } from '../wizard/nodePorts.js';
import { VsCodeCopilotPort, VsCodeSecretInputPort } from '../wizard/vscodePorts.js';
import { loadAtlassianConfig } from '../live/atlassianConfig.js';
import { recordContracts, type ProbeDeps } from './record.js';
import { openRecordedMcp } from './nodeRecord.js';

export const RECORD_CONTRACTS_COMMAND = 'jobs.recordContracts';

export function registerRecordContracts(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(RECORD_CONTRACTS_COMMAND, () => {
      runRecord(context).catch((err: unknown) => {
        void vscode.window.showErrorMessage(`Record contracts failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }),
  );
}

async function runRecord(context: vscode.ExtensionContext): Promise<void> {
  const extra = await askText('Record contracts (read-only)', {
    prompt: 'Optional: company words to hide besides the ones J.O.B.S finds itself (names, products), separated by commas. Press Enter to skip.',
  });
  if (extra === undefined) return;
  const repo = vscode.workspace.getConfiguration('jobs').get<string>('repo') || undefined;
  const persons = extra.split(',').map((s) => s.trim()).filter((s) => s.length > 1);

  const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'J.O.B.S: recording contracts (read-only probes)' }, async () => {
    const vault = new VsCodeSecretInputPort();
    const known: NonNullable<ProbeDeps['known']> = { persons, secrets: [], hosts: [] };
    let openMcp: ProbeDeps['openMcp'];
    try {
      const config = await loadAtlassianConfig(new NodeFsPort(), path.join(context.globalStorageUri.fsPath, 'mcp.json'));
      for (const u of [config.jiraUrl, config.confluenceUrl]) {
        try {
          if (u) known.hosts!.push(new URL(u).host);
        } catch {
          // not a URL: nothing to add
        }
      }
      const token = await vault.getSecret('atlassian-token', 'Atlassian personal access token (Jira & Confluence)');
      known.secrets!.push(token);
      openMcp = () => openRecordedMcp({ JIRA_URL: config.jiraUrl, CONFLUENCE_URL: config.confluenceUrl, JIRA_PERSONAL_TOKEN: token });
    } catch {
      openMcp = undefined; // reported as skipped, with the reason
    }
    return recordContracts({
      runner: new NodeCommandRunner(),
      repo,
      openMcp,
      copilot: new VsCodeCopilotPort(),
      platform: process.platform,
      recordedAt: new Date().toISOString().slice(0, 10),
      vscodeVersion: vscode.version,
      known,
    });
  });

  const skipped = result.skipped.map((s) => `${s.boundary}: ${s.reason}`).join('; ');
  const counts = Object.entries(result.report).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing to hide';
  const doc = await vscode.workspace.openTextDocument({ content: result.text, language: 'jsonl' });
  await vscode.window.showTextDocument(doc, { preview: true });

  if (Object.keys(result.leaks).length > 0) {
    void vscode.window.showErrorMessage(`Record contracts: the scrubbed file still contains ${Object.entries(result.leaks).map(([k, v]) => `${v} ${k}`).join(', ')}. Nothing was saved. Add the words to hide and run it again.`);
    return;
  }
  const choice = await askButtons(`Review the scrubbed contracts (hidden: ${counts}${skipped ? `; skipped: ${skipped}` : ''}). Save it?`, ['Save']);
  if (choice !== 'Save') return;
  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(os.homedir(), `jobs-contracts-recorded-${new Date().toISOString().slice(0, 10)}.jsonl`)),
    filters: { 'J.O.B.S contracts': ['jsonl'] },
    title: 'Save the scrubbed contracts to carry home',
  });
  if (!target) return;
  await vscode.workspace.fs.writeFile(target, Buffer.from(doc.getText(), 'utf8')); // what was reviewed is what is saved
  void vscode.window.showInformationMessage(`Saved ${path.basename(target.fsPath)}. Drop it into the lab's contracts/ folder.`);
}
