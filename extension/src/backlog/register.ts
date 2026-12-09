// Backlog refine-first: the editor wiring. Never imported by a test (needs `vscode`); the logic is refiner.ts, startGate.ts,
// trigger.ts and store.ts.
//
//   jobs.backlog.refine {key}         what the toast's "Refine in PO mode" button runs: queued behind running work, never interrupts it
//   jobs.backlog.resolve {key}        "Answer the open questions": PO mode (through the lock), then "Refine story" resumes the open session
//   jobs.backlog.writeRefined {key}   the refined story back to the ticket, after approval
//
// What other parts use:
//   backlogEvents(events, board, storagePath)   the Inbox marks new backlog tickets before the toast service sees them
//   backlogStartGate(context, sidecar)          the pipeline start's "Resolve first / Start anyway" hook

import * as vscode from 'vscode';
import { getApprovalPort } from '../autonomy/register.js';
import { askText } from '../cockpit/pageAskVscode.js';
import type { Board, StoredEvent } from '../inbox/feedTypes.js';
import { ticketTarget } from '../notify/actions.js';
import { notifyService } from '../notify/register.js';
import type { SidecarManager } from '../sidecarManager.js';
import { BacklogRefiner, syncRecord, type RefineOutcome } from './refiner.js';
import { PoLocalState } from '../po/actions/state.js';
import { workLedger } from '../cockpit/ledgerHub.js';
import { createStartGate, type StartGateAnswer } from './startGate.js';
import { FileBacklogStore } from './store.js';
import { markBacklog, readBacklogSettings } from './trigger.js';
import { getBudgetHub } from '../budget/hub.js';

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The Inbox's new events with every new backlog ticket marked, for the toast service. */
export function backlogEvents(events: StoredEvent[], board: Board | undefined, storagePath: string): StoredEvent[] {
  try {
    const cfg = vscode.workspace.getConfiguration('jobs');
    const store = new FileBacklogStore(storagePath);
    return markBacklog(events, board, { settings: readBacklogSettings((key) => cfg.get(key)), known: (key) => store.get(key) !== undefined });
  } catch (err) {
    console.log(`[jobs-backlog] could not mark the new backlog tickets: ${msg(err)}`);
    return events;
  }
}

/** The pipeline start's hook, over the same approval port as every other question. */
export function backlogStartGate(context: vscode.ExtensionContext, sidecar: SidecarManager): (key: string) => Promise<StartGateAnswer> {
  const storagePath = context.globalStorageUri.fsPath;
  const store = new FileBacklogStore(storagePath);
  return createStartGate({
    store,
    port: getApprovalPort(context),
    trace: (line) => console.log(line),
    sync: (key) => syncRecord(store, sidecar, storagePath, key),
  });
}

/** The follow-up toast for what the refine found, opening the ticket card. */
export function announceBacklog(key: string, text: string, tone: 'info' | 'good_news' | 'needs_you'): void {
  notifyService()?.raise({ type: 'followup', text, tone, ...(key ? { item: key, target: ticketTarget(key) } : {}) });
}

let active: BacklogRefiner | undefined;

/** The window's refiner, for the technical refinement's comment (`jobs_techRefinement`). Undefined until the Tickets services start. */
export const backlogRefiner = (): BacklogRefiner | undefined => active;

export function registerBacklog(context: vscode.ExtensionContext, refiner: BacklogRefiner): void {
  active = refiner;
  context.subscriptions.push({ dispose: () => (active = undefined) });
  const keyOf = async (arg?: { key?: string }, title = 'J.O.B.S: Refine a ticket'): Promise<string | undefined> => {
    const given = typeof arg?.key === 'string' ? arg.key.trim().toUpperCase() : '';
    if (given) return given;
    const typed = await askText(title, { prompt: 'The ticket key (for example ABC-123)' });
    return typed?.trim().toUpperCase() || undefined;
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.backlog.refine', async (arg?: { key?: string }) => {
      const key = await keyOf(arg);
      if (!key) return { status: 'cancelled' };
      getBudgetHub()?.beginOnce('refine', key); // a direct refine is recorded too (once)
      // The PO refinement is a run of the refinement pipeline: Context, then Investigate while the story checker reads it, then its end
      const L = workLedger();
      if (L && !L.refineOf(key)) L.startRefine(key, 'po', key, `PO - ${key}`);
      L?.refineStage(key, 'investigate', 'the story checker reads the ticket, its research and its acceptance criteria');
      const out = await refiner.refine(key).catch((err: unknown): RefineOutcome => ({ status: 'error', message: msg(err) }));
      if (L) {
        if (out.status === 'refined') {
          const said = `${out.open ? `${out.open} open question${out.open === 1 ? '' : 's'}` : 'nothing open'}`;
          if (out.comment === 'posted') L.finishRefine(key, 'posted', `${said}; the questions are on the ticket`);
          else if (out.comment === 'failed') L.finishRefine(key, 'failed', `${said}; the questions could not be posted`);
          else L.finishRefine(key, 'not-posted', out.comment === 'declined' ? `${said}; you chose not to post the questions` : `${said}: refined`);
        } else L.finishRefine(key, 'failed', out.message); // queued too: nothing ran, and nothing runs it later by itself
      }
      return { status: out.status, ...('message' in out ? { message: out.message } : {}) };
    }),
    vscode.commands.registerCommand('jobs.backlog.resolve', async (arg?: { key?: string }) => {
      const key = await keyOf(arg, 'J.O.B.S: Answer the open questions');
      if (!key) return { status: 'cancelled' };
      const entered = await refiner.openPoSession();
      if (!entered.ok) {
        void vscode.window.showWarningMessage(`J.O.B.S: ${entered.message}`);
        return { status: 'queued', message: entered.message };
      }
      void vscode.window.showInformationMessage(`J.O.B.S: PO mode is on for ${key}. Switch back with "J.O.B.S: Switch Mode (Dev/PO)" when you are done.`);
      await vscode.commands.executeCommand('jobs.refineStory', { key });
      return { status: 'ok' };
    }),
    vscode.commands.registerCommand('jobs.backlog.writeRefined', async (arg?: { key?: string }) => {
      const key = await keyOf(arg, 'J.O.B.S: Write the refined story');
      if (!key) return { status: 'cancelled' };
      const out = await refiner.writeRefined(key).catch((err: unknown) => ({ status: 'error' as const, message: msg(err) }));
      try {
        // The refinement's last phase, "Consent to write": done when the story was written, failed otherwise. Never fails the write.
        new PoLocalState(context.workspaceState).noteRefinePhase(key, 'consent', out.status === 'written' ? 'done' : 'failed', out.status === 'written' ? 'written to the ticket' : out.message.slice(0, 120));
      } catch {
        // a phase note never fails the write
      }
      void vscode.window.showInformationMessage(`J.O.B.S: ${out.status === 'written' ? `${key} now has the refined story.` : out.message}`);
      return out;
    }),
  );
}
