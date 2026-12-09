// The scope guard's answer (stage U4). A chat is for ONE item; when its work drifts (another ticket key, a "new topic", a chat grown long)
// `@jobs` ASKS "new topic?" (context/compaction.ts). "Open a new chat" runs this: a new Copilot chat with `@jobs` ready in the input. Its
// first turn registers it as ad-hoc work in the cockpit (Running, "Development"), which can be promoted to a ticket later through the
// existing promote path. Never imported by a test (needs `vscode`).

import * as vscode from 'vscode';
import { freshenRegularCheckout } from '../devagent/pipeline/freshenVscode.js';
import { adhocNames } from './adhocNamesVscode.js';

export function registerNewTopic(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.chat.newTopic', async () => {
      // W4: ad-hoc work starts from an up-to-date checkout. A branch that cannot fast-forward stops here, with the files named.
      if (!(await freshenRegularCheckout())) return { ok: false, error: 'the checkout could not be brought up to date' };
      try {
        await vscode.commands.executeCommand('workbench.action.chat.newChat');
        await new Promise((r) => setTimeout(r, 300));
        // The new chat is "Ad-Hoc #n" from the start: the number is taken now and the chat's first turn registers under it.
        const name = adhocNames(context).reserveNext();
        try {
          await vscode.commands.executeCommand('workbench.action.chat.open', { query: `/rename ${name}` });
          await new Promise((r) => setTimeout(r, 400));
        } catch {
          // an unnamed chat still registers as this ad-hoc item; only its History title differs
        }
        await vscode.commands.executeCommand('workbench.action.chat.open', { query: '@jobs ', isPartialQuery: true });
        return { ok: true };
      } catch (err) {
        void vscode.window.showInformationMessage('J.O.B.S: open a new Copilot chat and type @jobs to start the new topic there.');
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
}
