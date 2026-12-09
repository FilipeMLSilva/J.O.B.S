// The only research/po file that imports `vscode`. Builds the research service over the editor: Jira and Confluence clients, the configured repositories
// (`jobs.routing.repos`, `jobs.repo`), the routed model (the `development` role, kill switch and secret scan before anything is sent), the story checker (the sidecar's
// `po/detect`), the budget caps, and the person's questions as modals. Never imported by a test.

import * as vscode from 'vscode';
import { askPerson } from '../../cockpit/pageAskVscode.js';
import { confluenceEnvSource, confluenceSecretSource, confluenceTokenPresent } from '../../confluence/credentials.js';
import { vsCodeConfluence, configuredSpaces } from '../../confluence/vscodeConfluence.js';
import { AcceptanceFieldResolver } from '../../live/acceptanceField.js';
import { join } from 'node:path';
import { lifecycleFrom } from '../../po/actions/lifecycleConfig.js';
import { FileRunStore, JsonFile } from './fileStore.js';
import { vsCodeJira } from '../../jira/vscodeJira.js';
import { getModelServices } from '../../models/register.js';
import { routedPoModel } from '../../po/create/modelPort.js';
import { parseRepoRef } from '../../repoRef.js';
import type { SidecarManager } from '../../sidecarManager.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { sidecarAcChecker } from './acChecker.js';
import type { KnownRepo, RepoMemory } from './codeAccess.js';
import { PoResearchService, type Decisions, type DecisionStore } from './service.js';
import { ticketTextFromDraft, ticketTextFromIssue } from './ticketText.js';
import type { TicketDraft } from '../../po/create/model.js';

export interface PoResearchWiring {
  context: vscode.ExtensionContext;
  sidecar: SidecarManager;
  stopped(): Promise<boolean>;
  draft(id: string): TicketDraft | undefined;
  changed(): void;
  finished?(key: string, snapshot: import('./types.js').RunSnapshot): void;
  /** The Sync switch (S5b). */
  syncDefault?(): boolean;
}

/** `jobs.routing.repos` (with a local path) and `jobs.repo`, as repositories research can read. A repo with no checkout is cloned (blobless) from its host. */
export function configuredRepos(): KnownRepo[] {
  const cfg = vscode.workspace.getConfiguration('jobs');
  const routed = cfg.get<{ name?: string; path?: string }[]>('routing.repos') ?? [];
  const out: KnownRepo[] = [];
  for (const r of routed) {
    if (!r?.name) continue;
    const ref = parseRepoRef(r.name);
    out.push({ name: r.name, ...(r.path ? { checkout: r.path } : {}), ...(ref ? { remote: `https://${ref.host ?? 'github.com'}/${ref.owner}/${ref.repo}.git`, ghName: r.name } : {}) });
  }
  const main = cfg.get<string>('repo');
  if (main && !out.some((o) => o.name === main)) {
    const ref = parseRepoRef(main);
    out.push({ name: main, ...(ref ? { remote: `https://${ref.host ?? 'github.com'}/${ref.owner}/${ref.repo}.git`, ghName: main } : {}) });
  }
  return out;
}

export function createPoResearch(w: PoResearchWiring): PoResearchService {
  const { context } = w;
  const jira = vsCodeJira(context, (l) => console.log(l));
  const memory: RepoMemory = {
    get: (p) => context.workspaceState.get<string[]>(`jobs.po.research.repo.${p}`),
    set: (p, r) => void context.workspaceState.update(`jobs.po.research.repo.${p}`, r),
  };
  const runner = new NodeCommandRunner();
  // What research keeps survives a reload: the runs (resume, findings) and the person's overrule / skip decisions.
  const dir = join(context.globalStorageUri.fsPath, 'po-research');
  const store = new FileRunStore(join(dir, 'runs'));
  const file = new JsonFile<Decisions>(join(dir, 'decisions.json'), () => ({}));
  const decisions: DecisionStore = { load: () => file.read(), save: (all) => file.write(all) };
  const acceptance = new AcceptanceFieldResolver(jira, () => vscode.workspace.getConfiguration('jobs').get<string>('jira.acceptanceCriteriaField'));
  // `hasToken` is read inside a run and must be synchronous: it is refreshed (a real read of the sources) at the start of every run.
  let tokenKnown = false;
  const refreshAccess = async (): Promise<void> => {
    const url = vscode.workspace.getConfiguration('jobs').get<string>('confluence.url')?.trim();
    tokenKnown = !!url && (await confluenceTokenPresent({ env: confluenceEnvSource(), secret: confluenceSecretSource({ get: async (k) => context.secrets.get(k) }) }));
  };
  let used = 0;
  return new PoResearchService({
    async textOf(key) {
      const draft = w.draft(key);
      if (draft) return ticketTextFromDraft(draft);
      try {
        const acIds = await acceptance.fieldIds().catch(() => [] as string[]);
        const raw = await jira.issue(key, ['summary', 'description', 'components', 'parent', 'project', 'labels', ...acIds]);
        const lc = lifecycleFrom((k) => vscode.workspace.getConfiguration('jobs.po').get(k));
        return ticketTextFromIssue(key, raw, acIds, [lc.refineByDevs, lc.poCheck, lc.backlogReady]);
      } catch {
        return undefined;
      }
    },
    known: () => configuredRepos(),
    memory,
    // Asked in the page as a list to search and tick (the likely ones ticked),
    // natively as a QuickPick (several can be ticked) when the page is not showing: cockpit/pageAskVscode.ts has the rule
    async ask(question, options) {
      const a = await askPerson({ kind: 'choose', title: question, options });
      return a.ok ? a.value : undefined;
    },
    async pickRepos(o) {
      const a = await askPerson({ kind: 'pick', subject: `repos:${o.key}`, key: o.key, title: `Which repositories does ${o.key} change?`, detail: `Research reads the code of the repositories you tick (${o.project}). J.O.B.S remembers your answer for ${o.project}.`, multi: true, options: o.options.map((x) => ({ id: x, label: x })), likely: o.likely, search: 'Search repositories', done: 'Research these' });
      return a.ok ? a.values : undefined;
    },
    async confirm(question) {
      const a = await askPerson({ kind: 'choose', title: question, options: ['Fetch', 'Use what is there'] });
      return a.ok && a.value === 'Fetch';
    },
    ...(w.syncDefault ? { syncDefault: w.syncDefault } : {}),
    base: () => {
      const budget = vscode.workspace.getConfiguration('jobs.budget');
      const model = routedPoModel({
        provider: () => getModelServices()?.provider,
        stopped: () => w.stopped(),
        scan: async (text) => (await w.sidecar.request<{ found?: boolean }>('review/scanSecrets', { diff: text })).found === true,
      });
      return {
        runner,
        jira,
        confluence: { reader: vsCodeConfluence(context, (l) => console.log(l)), spaces: configuredSpaces(), hasToken: () => tokenKnown },
        ...(model ? { model } : {}),
        acChecker: sidecarAcChecker(w.sidecar),
        limits: { maxModelRequestsPerRun: budget.get<number>('maxModelRequestsPerRun', 0), maxModelRequestsPerDay: budget.get<number>('maxModelRequestsPerDay', 0) },
        usedToday: () => used,
        onModelCall: () => void used++,
        log: (l) => console.log(l),
      };
    },
    store,
    decisions,
    refreshAccess,
    changed: w.changed,
    ...(w.finished ? { finished: w.finished } : {}),
    now: () => Date.now(),
  });
}
