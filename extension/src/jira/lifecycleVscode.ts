// The editor side of the ticket lifecycle sync (stage J, M4): the one TicketLifecycle (the Jira client, `jobs.jira.transitions`,
// `jobs.jira.autoTransitions`, the summarize model for the merge note), the commands a toast button or the follow-ups list runs, and
// the hooks the Inbox poll and the Dev pipeline's PR delivery call. Never imported by a test (needs `vscode`); the logic is
// lifecycle.ts and lifecycleFeed.ts.
//
//   jobs.jira.lifecycle.accept {id}   yes to a waiting question (move to In Review / Done + the note)
//   jobs.jira.lifecycle.decline {id}  no
//   jobs.jira.followUps               the waiting questions in one list, with the drafted note, to accept, edit or decline

import * as vscode from 'vscode';
import { criteriaMarks } from '../acceptance/marks.js';
import { getBudgetHub } from '../budget/hub.js';
import { ticketTarget } from '../notify/actions.js';
import { notifyService } from '../notify/register.js';
import { sidecarRoleAsk } from '../models/ask.js';
import type { SidecarManager } from '../sidecarManager.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { readContextMaxChars } from '../live/settings.js';
import { FileTransitionMemory } from '../viewers/transitions.js';
import { askPick, askPickText, askText } from '../cockpit/pageAskVscode.js';
import type { GitHubClient } from '../github/client.js';
import type { JiraClient } from './client.js';
import { FileLifecycleMemory, orderLabel, TicketLifecycle, type LifecycleItem, type MergeCommentAsk } from './lifecycle.js';
import { LifecycleFeed, publishLifecycle, type PublishLifecycle } from './lifecycleFeed.js';

let life: TicketLifecycle | undefined;

/** The lifecycle if it exists already (the Inbox builds it at startup); undefined before that. */
export function lifecycleNow(): TicketLifecycle | undefined {
  return life;
}

/** The one lifecycle for the editor. `sidecar` is for the merge note's model call. */
export function vsCodeLifecycle(context: vscode.ExtensionContext, jira: JiraClient, sidecar: SidecarManager): TicketLifecycle {
  if (life) return life;
  const storagePath = context.globalStorageUri.fsPath;
  const cfg = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('jobs');
  const role = sidecarRoleAsk(sidecar, { storagePath, budget: () => vsCodeBudgetSettings.read(), maxContextChars: readContextMaxChars });
  const commentAsk: MergeCommentAsk = {
    ask: async (vars) => {
      const r = await role.ask('merge-comment', vars, { maxValueChars: 1500 });
      return r.ok ? { ok: true, text: r.text } : { ok: false, message: r.message };
    },
  };
  life = new TicketLifecycle({
    jira,
    config: () => ({ transitions: cfg().get<Record<string, string[]>>('jira.transitions', {}), autoTransitions: cfg().get<boolean>('jira.autoTransitions', false) === true }),
    memory: new FileLifecycleMemory(storagePath),
    transitionMemory: new FileTransitionMemory(storagePath),
    chooseTransition: async (key, step, available, from) =>
      askPickText(
        `Which Jira transition means '${step}' for ${key}${from ? ` (now ${from}; Jira lists only the moves out of it)` : ''}? J.O.B.S asks once and remembers.`,
        available.map((t) => t.name),
        { placeholder: 'Nothing is written until you choose; Escape writes nothing.' },
      ),
    commentAsk,
    notify: (text, tone, item) => raise(text, tone, item),
    trace: (line) => console.log(line),
    met: (key) => criteriaMarks()?.metTexts(key) ?? [],
    delivered: (key, step) => void getBudgetHub()?.deliver(key, step),
    boardId: () => Number(cfg().get<number>('jira.boardId', 0)) || undefined,
  });
  return life;
}

function raise(text: string, tone: 'info' | 'good_news' | 'needs_you', item?: LifecycleItem): void {
  notifyService()?.raise({
    type: 'followup',
    text,
    tone,
    ...(item ? { item: item.key, title: item.key, target: ticketTarget(item.key), actions: [
      { id: 'jira-yes', label: item.kind === 'decide-done' ? 'Move to Done and post the note' : orderLabel(item.kind), command: 'jobs.jira.lifecycle.accept', args: { id: item.id }, background: true },
    ] } : {}),
  });
}

/** The poll hooks: the Inbox calls `onView` after a poll and `onEvents` with the new events. */
export function vsCodeLifecycleFeed(life: TicketLifecycle, jira: JiraClient, github: GitHubClient): LifecycleFeed {
  return new LifecycleFeed({
    life,
    jira,
    mergeSha: async (repo, number) => {
      const parts = repo.split('/');
      if (parts.length < 3) return undefined;
      const host = parts.slice(0, -2).join('/');
      const r = await github.rest(host).get(`repos/${parts.slice(-2).join('/')}/pulls/${number}`);
      const sha = (r.body as { merge_commit_sha?: unknown } | null)?.merge_commit_sha;
      return typeof sha === 'string' && sha ? sha : undefined;
    },
    trace: (line) => console.log(line),
  });
}

/** For the Dev pipeline's publish step. */
export function vsCodePublishLifecycle(life: TicketLifecycle, jira: JiraClient): PublishLifecycle {
  return publishLifecycle(life, jira, (line) => console.log(line));
}

const runId = (): string => `lc-${Date.now()}`;

export function registerLifecycleCommands(context: vscode.ExtensionContext, life: TicketLifecycle): void {
  const answer = (out: { status: string; message?: string }): void => {
    const text = out.status === 'moved' || out.status === 'done' ? 'Jira is updated.' : (out as { message?: string }).message ?? `Nothing was changed (${out.status}).`;
    void vscode.window.showInformationMessage(`J.O.B.S: ${text}`);
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.jira.lifecycle.accept', async (arg?: { id?: string }) => {
      if (!arg?.id) return { status: 'error', message: 'no question id' };
      const out = await life.accept(arg.id, runId());
      answer(out);
      return out;
    }),
    vscode.commands.registerCommand('jobs.jira.lifecycle.decline', (arg?: { id?: string }) => {
      if (arg?.id) life.decline(arg.id);
      return { status: 'declined' };
    }),
    vscode.commands.registerCommand('jobs.jira.followUps', async () => {
      const items = life.items();
      if (items.length === 0) {
        void vscode.window.showInformationMessage('J.O.B.S: no Jira follow-ups are waiting.');
        return { status: 'empty' };
      }
      const picked = await askPick(
        'J.O.B.S: Jira follow-ups',
        items.map((i) => ({ label: i.text, description: i.key, ...(i.comment ? { detail: `Note: ${i.comment}` } : {}), value: { item: i } })),
        { placeholder: 'Each one is a move Jira is behind on. Nothing is written until you carry it out.' },
      );
      if (!picked) return { status: 'cancelled' };
      const actions = picked.item.kind === 'decide-done' ? ['Move to Done and post the note', 'Edit the note first'] : [orderLabel(picked.item.kind)];
      const what = await askPickText(picked.item.text, actions);
      if (!what) return { status: 'cancelled' };
      if (what.startsWith('Edit')) {
        const text = await askText(`The note on ${picked.item.key}`, { ...(picked.item.comment ? { value: picked.item.comment } : {}), prompt: 'Two or three plain sentences. J.O.B.S adds its "Written by" line.' });
        if (text === undefined) return { status: 'cancelled' };
        life.edit(picked.item.id, text);
      }
      const out = await life.accept(picked.item.id, runId());
      answer(out);
      return out;
    }),
  );
}
