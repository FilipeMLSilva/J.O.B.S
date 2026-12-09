//. The host side:
//   Full documentation settings   opens (or brings back) the repository's `Docs - <repo>` chat in J.O.B.S Dev, told to configure only: it reads the status with
//                                 `jobsDocsConfig` (action get), proposes the scope and the pace, and saves each change after the person's yes (action set).
//   Run full documentation        the ONE way the full documentation starts: the person sees what it will do (sources, runs, model requests), confirms,
//                                 and the repository's documentation ticket runs (created first when there is none); its docs step asks the cost once more.
// The chat's tool never arms or starts the run. Never imported by a test (docsConfig.ts holds the logic).

import { existsSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import * as vscode from 'vscode';
import { askButtons, askPick } from '../../cockpit/pageAskVscode.js';
import { workspaceCheckouts } from '../../adhoc/workRepoVscode.js';
import { chatSwitcher, chatSwitchTarget } from '../../chats/switchVscode.js';
import { DEV_AGENT } from '../../chats/agents.js';
import { openNamedChat } from '../../handoff/chat.js';
import { tunable } from '../../resilience/tunables.js';
import { checkDocsPatch, DocsConfigStore, FullDocsArming, inDocsScope, type RepoDocsConfig } from './docsConfig.js';
import { describeLayout, isDocumentable, layoutOf, listRepoFiles } from './docsLayout.js';
import { docsWorkIn } from './docsStep.js';
import { repoAt, type DocsTicketHooks } from './docsTicketVscode.js';

export const fullDocsChatTitle = (repo: string): string => `Docs - ${repo.split('/').pop()}`;

/** The checkouts J.O.B.S knows: the window's folders, then `jobs.routing.repos`' local paths. */
function checkouts(): string[] {
  const routed = (vscode.workspace.getConfiguration('jobs.routing').get<{ path?: string }[]>('repos') ?? []).map((r) => r.path).filter((p): p is string => !!p && isAbsolute(p) && existsSync(join(p, '.git')));
  return [...new Set([...workspaceCheckouts((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)), ...routed])];
}

/** A checkout from what the caller gave (a folder, `owner/name` or a name), else the person's pick; undefined when there is none. */
export async function resolveCheckout(given?: string): Promise<{ root: string; repo: string } | undefined> {
  if (given && isAbsolute(given) && existsSync(join(given, '.git'))) return { root: given, repo: await repoAt(given) };
  const all = await Promise.all(checkouts().map(async (root) => ({ root, repo: await repoAt(root) })));
  if (given) {
    const want = given.toLowerCase().split('/').slice(-2).join('/');
    const hit = all.find((c) => c.repo.toLowerCase() === want || c.repo.toLowerCase().endsWith(`/${want}`) || basename(c.root).toLowerCase() === want);
    if (hit) return hit;
  }
  if (all.length === 1) return all[0];
  if (all.length === 0) return undefined;
  const pick = await askPick('Which repository?', all.map((c) => ({ label: c.repo, description: c.root, value: c.root })), { placeholder: 'The repository whose full documentation to configure or run' });
  return all.find((c) => c.root === pick);
}

export interface FullDocsStatus {
  repo: string;
  root: string;
  ticket?: string;
  structure: string;
  sources: number;
  inScope: number;
  toWrite: number;
  perRun: number;
  runs: number;
  config?: RepoDocsConfig;
  armed: boolean;
}

export async function fullDocsStatus(root: string, repo: string, storagePath: string, hooks: DocsTicketHooks): Promise<FullDocsStatus> {
  const config = await new DocsConfigStore(storagePath).get(repo);
  const layout = (await layoutOf(root).catch(() => undefined)) ?? { kind: 'jobs' as const, dir: 'docs/generated' };
  const sources = (await listRepoFiles(root).catch(() => [] as string[])).filter(isDocumentable);
  const scoped = sources.filter((f) => inDocsScope(f, config));
  const work = await docsWorkIn(root, layout, scoped).catch(() => ({ generate: scoped, update: [] }));
  const toWrite = work.generate.length + work.update.length;
  const perRun = config?.maxFilesPerRun ?? tunable('docs.maxFiles');
  const ticket = await hooks.ticketOf(repo).catch(() => undefined);
  return { repo, root, ...(ticket ? { ticket } : {}), structure: describeLayout(layout), sources: sources.length, inScope: scoped.length, toWrite, perRun, runs: Math.ceil(toWrite / Math.max(1, perRun)), ...(config ? { config } : {}), armed: await new FullDocsArming(storagePath).armed(repo) };
}

export function statusText(s: FullDocsStatus): string {
  const cfg = s.config;
  return [
    `Repository: ${s.repo} (${s.root})`,
    `Documentation ticket: ${s.ticket ?? 'none yet (Run full documentation creates it)'}`,
    `Structure: ${s.structure}`,
    `Sources: ${s.sources} documentable, ${s.inScope} in scope, ${s.toWrite} without an up-to-date document`,
    `Scope: include ${cfg?.include?.length ? cfg.include.join(', ') : 'everything'}; exclude ${cfg?.exclude?.length ? cfg.exclude.join(', ') : 'nothing'}`,
    `Pace: ${s.perRun} source(s) per run (one model request each), so about ${s.runs} run(s) and ${s.toWrite} model request(s) for what is left`,
    `Armed: ${s.armed ? 'yes (the next run of the documentation ticket documents every source in scope)' : 'no'}`,
  ].join('\n');
}

/** The tool `jobsDocsConfig`: read the status and settings, or save a change after the person's yes. It never starts or arms the run. */
export async function docsConfigTool(input: Record<string, unknown>, storagePath: string, hooks: DocsTicketHooks): Promise<string> {
  const target = await resolveCheckout(typeof input.repo === 'string' ? input.repo : undefined);
  if (!target) return 'No checkout of that repository is known: open its folder in this window or give its local path in jobs.routing.repos, then call again with repo set to its folder.';
  const action = input.action === 'set' ? 'set' : 'get';
  if (action === 'get') return `${statusText(await fullDocsStatus(target.root, target.repo, storagePath, hooks))}\n\nThe full documentation runs only when the person presses Run full documentation (the cockpit's documentation ticket card, or the J.O.B.S: Run full documentation command). You cannot start it.`;
  const checked = checkDocsPatch(input);
  if (!checked.ok) return `Not saved: ${checked.error}.`;
  const clear = Array.isArray(input.clear) ? (input.clear as unknown[]).filter((k): k is keyof RepoDocsConfig => k === 'include' || k === 'exclude' || k === 'maxFilesPerRun') : [];
  if (!Object.keys(checked.value).length && !clear.length) return 'Nothing to save: give include, exclude, maxFilesPerRun or clear.';
  const lines = [
    ...(checked.value.include ? [`include: ${checked.value.include.join(', ')}`] : []),
    ...(checked.value.exclude ? [`exclude: ${checked.value.exclude.join(', ')}`] : []),
    ...(checked.value.maxFilesPerRun ? [`${checked.value.maxFilesPerRun} source(s) per run`] : []),
    ...(clear.length ? [`back to the default: ${clear.join(', ')}`] : []),
  ];
  const yes = await askButtons(`J.O.B.S: save the full documentation settings of ${target.repo}?`, ['Save'], { detail: lines.join('\n') });
  if (yes !== 'Save') return 'The person did not save it. Nothing changed.';
  await new DocsConfigStore(storagePath).set(target.repo, { ...checked.value, ...(clear.length ? { clear } : {}) });
  return `Saved.\n\n${statusText(await fullDocsStatus(target.root, target.repo, storagePath, hooks))}`;
}

export function settingsPrompt(repo: string, root: string): string {
  return [
    `Help me configure the FULL documentation of ${repo} (${root}) before I run it. It documents every source of the repository, one model request per source, so it takes a long time and costs money: we decide its scope and pace first.`,
    '1. Call jobsDocsConfig (action "get", repo set to the folder above) and tell me, in a few lines, what it would document now and what that costs.',
    '2. Look at the repository yourself (its folders, what is generated, vendored, fixtures or tests, what is business logic or UI) and propose include / exclude globs and a pace (sources per run). Explain each in one line.',
    '3. Save only what I agree to, with jobsDocsConfig (action "set"); I confirm each save. Check the result with action "get".',
    'Never start or arm the documentation yourself and never call jobsStartPipeline for it: when I am happy I press Run full documentation in the cockpit (or the J.O.B.S: Run full documentation command).',
  ].join('\n');
}

export function registerFullDocs(context: vscode.ExtensionContext, storagePath: string, hooks: DocsTicketHooks): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.fullDocs.settings', async (arg?: { repo?: string }) => {
      const target = await resolveCheckout(arg?.repo);
      if (!target) return void (await askButtons('J.O.B.S: no checkout is open to configure. Open the repository folder in this window, or give its path in jobs.routing.repos.', ['OK']));
      const title = fullDocsChatTitle(target.repo);
      // An open settings chat is brought back as it is; otherwise a new one starts with the settings prompt (the person clicked: it opens in front).
      const shown = await chatSwitcher()?.focus(title, { focusOnly: true, target: chatSwitchTarget() });
      if (shown?.ok) return;
      const exec = (command: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(vscode.commands.executeCommand(command, ...args));
      chatSwitcher()?.expect(title);
      await openNamedChat(
        { exec, commands: () => Promise.resolve(vscode.commands.getCommands(true)), clipboard: (t) => Promise.resolve(vscode.env.clipboard.writeText(t)), toast: (m) => void askButtons(`J.O.B.S: ${m}`, ['OK']), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), trace: (l) => console.log(l) },
        { title, query: settingsPrompt(target.repo, target.root), agent: DEV_AGENT, tag: 'jobs-docs' },
      );
    }),
    vscode.commands.registerCommand('jobs.fullDocs.run', async (arg?: { repo?: string }) => {
      const target = await resolveCheckout(arg?.repo);
      if (!target) return void (await askButtons('J.O.B.S: no checkout is open to document. Open the repository folder in this window, or give its path in jobs.routing.repos.', ['OK']));
      const s = await fullDocsStatus(target.root, target.repo, storagePath, hooks);
      if (s.toWrite === 0) return void (await askButtons(`J.O.B.S: every source in scope of ${s.repo} already has an up-to-date document. Nothing to run.`, ['OK']));
      const thisRun = Math.min(s.perRun, s.toWrite);
      const pick = await askButtons(
        `J.O.B.S: run the FULL documentation of ${s.repo}? This run documents ${thisRun} of ${s.toWrite} source(s) (~${thisRun} model request(s)); about ${s.runs} run(s) in all, each started from this button.`,
        ['Run full documentation', 'Settings first'],
        { detail: `${statusText(s)}\n\nIt runs as the documentation ticket ${s.ticket ?? '(created now in Jira)'}, in the background; its documentation step asks the exact cost once more before any model request.` },
      );
      if (pick === 'Settings first') return void vscode.commands.executeCommand('jobs.fullDocs.settings', { repo: target.root });
      if (pick !== 'Run full documentation') return;
      const key = s.ticket ?? (await hooks.create(s.repo, ''));
      if (!key) return;
      await new FullDocsArming(storagePath).arm(s.repo);
      console.log(`[jobs-docs] ${s.repo}: full documentation armed by the person; ${key} starts`);
      const out = (await vscode.commands.executeCommand('jobs.dispatchInChat', { kind: 'start', key })) as { status?: string; message?: string } | undefined;
      if (out?.status === 'error') {
        await new FullDocsArming(storagePath).consume(s.repo);
        await askButtons(`J.O.B.S: the documentation ticket ${key} did not start: ${out.message ?? 'unknown'}. Nothing was armed.`, ['OK']);
      }
    }),
  );
}
