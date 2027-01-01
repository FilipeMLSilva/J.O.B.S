//

import { basename, dirname } from 'node:path';
import * as vscode from 'vscode';
import { inboxShared } from '../../inbox/panel.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { fromConfirm } from '../../viewers/approvals.js';
import { PoHandoff, type HandoffSidecar } from '../../viewers/handoff.js';
import { PortViewerJira } from '../../viewers/jira.js';
import { sidecarBreakage } from '../../viewers/services.js';
import { DocsTicketStore, docsTicketDraft, repoNameOf } from './docsTicket.js';
import { askButtons } from '../../cockpit/pageAskVscode.js';
import { flowIsLive } from '../../flow/live.js';

export interface DocsTicketHooks {
  suggest(repos: { repo: string; root: string }[], key: string): void;
  establish(key: string, root: string): Promise<boolean>;
  /** The repository's documentation ticket, if it has one. */
  ticketOf(repo: string): Promise<string | undefined>;
  /** Creates it (the person asked for it: Run full documentation on a repository with none). Its key, or undefined when it was not created. */
  create(repo: string, fromKey: string): Promise<string | undefined>;
}

/** The repository a checkout (or one of its worktrees) belongs to, from its origin. */
export async function repoAt(root: string): Promise<string> {
  const out = await new NodeCommandRunner().run('git', ['-C', root, 'remote', 'get-url', 'origin'], {}).catch(() => undefined);
  const ref = repoNameOf(out && out.code === 0 ? out.stdout : undefined, '');
  if (ref) return ref;
  // an origin that is a plain folder names no owner: the repository's own folder, never the name of the worktree the run made beside it
  const git = await new NodeCommandRunner().run('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {}).catch(() => undefined);
  return basename(git && git.code === 0 && git.stdout.trim() ? dirname(git.stdout.trim()) : root);
}

export function docsTicketHooks(sidecar: HandoffSidecar, storagePath: string, trace: (line: string) => void): DocsTicketHooks {
  const store = new DocsTicketStore(storagePath);
  const askedThisWindow = new Set<string>();

  const create = async (repo: string, fromKey: string): Promise<string | undefined> => {
    const shared = inboxShared();
    if (!shared) return void vscode.window.showWarningMessage('J.O.B.S: Jira is not connected yet, so the documentation ticket was not created.');
    const cfg = vscode.workspace.getConfiguration('jobs');
    const project = cfg.get<string>('jira.projectKey', '').trim() || fromKey.split('-')[0] || '';
    if (!project) return void vscode.window.showWarningMessage('J.O.B.S: set jobs.jira.projectKey so the documentation ticket has a project.');
    const handoff = new PoHandoff({
      sidecar,
      storagePath,
      approvals: fromConfirm({ confirm: async () => true, trace }),
      jira: new PortViewerJira(shared.jira, () => cfg.get<string>('jira.acceptanceCriteriaField')),
      trace,
      breakage: sidecarBreakage(sidecar, storagePath),
    });
    const made = await handoff.createTicket(project, docsTicketDraft(repo), { byPerson: true });
    if (made.status !== 'created') return void vscode.window.showWarningMessage(`J.O.B.S: the documentation ticket was not created: ${made.message}`);
    await store.record(repo, made.key);
    trace(`[jobs-docs] ${made.key} is the documentation ticket of ${repo}`);
    const key = made.key;
    void vscode.window.showInformationMessage(`J.O.B.S: created ${made.key}, the documentation ticket of ${repo}. Its run documents every source of the repository when you press Run full documentation; from then on each change keeps its documents up to date.`);
    return key;
  };

  return {
    suggest(repos, key) {
      // In Flow nothing stops for what can be settled without the person: the ticket goes on, its run says it had no documents, and Dev suggests it
      if (flowIsLive()) return trace(`[jobs-docs] ${key}: no documentation structure; not asked about in Flow`);
      void (async () => {
        for (const r of repos) {
          const repo = await repoAt(r.root);
          if (askedThisWindow.has(repo.toLowerCase()) || (await store.ticketOf(repo))) continue;
          askedThisWindow.add(repo.toLowerCase());
          const pick = await askButtons(
            `J.O.B.S: ${repo} has no documentation structure, so ${key} goes out without documents. Documentation is part of every change once a repository has it: create a ticket dedicated to setting it up?`,
            ['Create documentation ticket', 'Not now'],
            { toast: true },
          );
          if (pick === 'Create documentation ticket') await create(repo, key).then(() => undefined).catch((err: unknown) => void vscode.window.showWarningMessage(`J.O.B.S: the documentation ticket was not created: ${err instanceof Error ? err.message : String(err)}`));
        }
      })();
    },
    async establish(key, root) {
      return store.isDocsTicket(key, await repoAt(root));
    },
    ticketOf: (repo) => store.ticketOf(repo),
    create,
  };
}
