// E2: `J.O.B.S: Developer agent (no commit)`. Asks for a ticket key or a task, runs the
// engine, and tells the person what happened. Never imported by a test.

import * as vscode from 'vscode';
import { workLedger } from '../cockpit/ledgerHub.js';
import { TICKET_KEY_RE } from '../live/ticketSource.js';
import { resultText } from './engine.js';
import { pipelineResultText } from './pipeline/session.js';
import type { DevAgentRunner } from './vscodeHost.js';
import { getBudgetHub } from '../budget/hub.js';
import { askNote, askText } from '../cockpit/pageAskVscode.js';

const RUN_FIELDS = ['from', 'instructions', 'previous', 'task', 'adopted', 'rewind', 'workFolder'] as const;

/** The run's own fields of the command's argument (strings only). */
function pick(arg: Partial<Record<(typeof RUN_FIELDS)[number], unknown>>): Partial<Record<(typeof RUN_FIELDS)[number], string>> {
  const out: Partial<Record<(typeof RUN_FIELDS)[number], string>> = {};
  for (const k of RUN_FIELDS) if (typeof arg[k] === 'string' && arg[k]) out[k] = arg[k] as string;
  return out;
}

export function registerDevAgentCommand(context: vscode.ExtensionContext, runner: DevAgentRunner): void {
  context.subscriptions.push(
    // `arg.ticketKey` skips the question: Run ticket hands a repo set to `local` here (Expose Mechanism).
    // `arg.pipeline` is a pipeline run (Run ticket, or the no-coding-agent decision): the writer works on the
    // ticket branch and asks before it commits. Without it the command is the standalone, no-commit agent.
    // A re-plan, a step back or adopted work also carries the person's words for the planner (`instructions`, `previous`), Development's
    // first `task`, the `adopted` change and the `rewind` step (devagent/pipeline/redirect.ts).
    vscode.commands.registerCommand('jobs.devAgent', async (arg?: { ticketKey?: string; pipeline?: boolean; from?: string; instructions?: string; previous?: string; task?: string; adopted?: string; rewind?: string; workFolder?: string }) => {
      if (arg?.pipeline === true && typeof arg.ticketKey === 'string' && TICKET_KEY_RE.test(arg.ticketKey)) {
        const ticketKey = arg.ticketKey;
        getBudgetHub()?.beginOnce('start', ticketKey); // an autonomous or direct start is recorded too (once: the dispatch may have begun it)
        // No progress notification; the chat that follows the run and the cockpit's row show where it is
        const done = await runner.runPipeline({ ticketKey, ...pick(arg) });
        // the end text is also returned, so the chat that follows the run (chatFollow.ts) says how it ended.
        if (done.kind === 'not_applied') {
          if (done.result.kind === 'refused' || done.result.kind === 'nothing') void vscode.window.showWarningMessage(`J.O.B.S: ${resultText(done.result)}`);
          else if (done.result.kind === 'error') void vscode.window.showErrorMessage(`J.O.B.S: ${resultText(done.result)}`);
          return { text: resultText(done.result) };
        }
        const text = `J.O.B.S: ${pipelineResultText(done)}`;
        if (done.kind === 'commit_failed' || done.kind === 'delivery_failed') void askNote(text, { tone: 'error' });
        else if (done.kind === 'delivered' || done.kind === 'verified' || (done.kind === 'committed' && !done.secrets && !done.unverified)) void vscode.window.showInformationMessage(text);
        else void vscode.window.showWarningMessage(text);
        return { text: pipelineResultText(done) };
      }
      const given = typeof arg?.ticketKey === 'string' && TICKET_KEY_RE.test(arg.ticketKey) ? arg.ticketKey : undefined;
      const text = given ?? (await askText('J.O.B.S: Developer agent (no commit)', {
        prompt: 'A ticket key (for example ABC-123), or describe the task. Edits go into your working tree only; nothing is staged, committed or pushed.',
      }));
      const value = text?.trim();
      if (!value) return;
      const input = TICKET_KEY_RE.test(value) ? { ticketKey: value } : { task: value };
      const go = async (): Promise<Awaited<ReturnType<typeof runner.run>>> => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'J.O.B.S: developer agent' }, () => runner.run(input));
      // A run on a ticket is a dispatched agent in the cockpit's Running list; a free-text task has no item to hang on.
      const L = workLedger();
      const result = await (L && 'ticketKey' in input && input.ticketKey ? L.track('write', { key: input.ticketKey }, input.ticketKey, go, (r) => ({ ok: r.kind === 'applied' })) : go());
      // The engine reports an applied run itself (and warns on a secret); say the rest here.
      if (result.kind === 'refused' || result.kind === 'nothing') void vscode.window.showWarningMessage(`J.O.B.S: ${resultText(result)}`);
      else if (result.kind === 'error') void vscode.window.showErrorMessage(`J.O.B.S: ${resultText(result)}`);
      else if (result.kind === 'declined') void vscode.window.showInformationMessage('J.O.B.S: nothing was changed.');
    }),
  );
}
