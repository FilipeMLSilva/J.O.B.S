//

import * as vscode from 'vscode';
import { lifecycleFrom } from '../po/actions/lifecycleConfig.js';
import { getApprovalPort } from '../autonomy/register.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import { inboxShared } from '../inbox/panel.js';
import { contributeReload } from '../live/reloadVscode.js';
import { noteToolTrace } from '../learn/hub.js';
import { readContextMaxChars, readRouting } from '../live/settings.js';
import { CheckoutReader } from '../review/checkout.js';
import { reviewIntegration } from '../review/integrationVscode.js';
import { GhPrDiff } from '../review/ghReview.js';
import type { SidecarManager } from '../sidecarManager.js';
import { createViewerApprovals } from './approvals.js';
import { resilience } from '../resilience/report.js';
import { TicketActions } from './ticketActions.js';
import { FileTransitionMemory } from './transitions.js';
import { ticketKeyOfPr, type PrActions } from './prActions.js';
import { buildPrServices, buildTicketServices, sidecarBreakage, type PrServices, type TicketServices } from './services.js';
import { FileReReviewIgnores, FileSeenStore } from './seenStore.js';
import { sidecarRoleAsk } from '../models/ask.js';
import { lightPrescreen } from '../models/prescreen.js';
import { buildRecheckerFor } from './recheck.js';
import { announceBacklog, registerBacklog } from '../backlog/register.js';
import { BacklogRefiner } from '../backlog/refiner.js';
import { FileBacklogStore } from '../backlog/store.js';
import { badgeOf } from '../backlog/types.js';
import { masterSession } from '../context/register.js';
import { workLedger } from '../cockpit/ledgerHub.js';
import { reviewInProgress } from '../cockpit/ledger.js';
import { researchSourcesFor, reviewResearchFor } from '../research/researchVscode.js';
import { initAcceptance, type AcceptanceRuntime } from '../acceptance/acceptanceVscode.js';
import type { PrRow } from './types.js';
import { GOAL_MAX_CHARS, shortPrList, shortPrRef, unifiedGoal, type PrCandidate } from '../review/siblings.js';
import { nodeRepoHosts } from '../repoHostNode.js';
import { getBudgetHub } from '../budget/hub.js';
import { criteriaRows, DeepReviews, progressLine, type DeepReviewState } from '../review/deepReview.js';
import { setDeepReviewHub } from '../review/deepReviewHub.js';
import { FilePlanStore, planForReview } from '../devagent/pipeline/planStore.js';
import type { IntegrationEvidence } from '../review/integration.js';
import type { PrDiffPort } from '../review/ports.js';
import { prRefsOf } from '../handoff/context.js';
import { TICKET_KEY_RE } from '../live/ticketSource.js';
import { tunable } from '../resilience/tunables.js';
import { getModelServices } from '../models/register.js';
import { suspendedReason } from '../autonomy/state.js';
import { criteriaMarks } from '../acceptance/marks.js';
import { acceptanceFor } from '../devagent/pipeline/session.js';
import { acceptanceRuntime } from '../acceptance/acceptanceVscode.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createPrSessionReviewer, prModeInstructions } from '../review/prSession.js';
import { lmSessionModel } from '../runner/sessionVscode.js';
import { ActionRecorder, nodeRecordFile } from '../runner/record.js';
import { selectConcreteModel } from '../modelSelection.js';
import { isAutoModel } from '../modelChoice.js';
import { parseMap } from '../roster/map.js';
import { parseAllPicks, resolveSlots } from '../roster/slots.js';
import { slotPicks } from '../flows/lines.js';
import { FlowShelf } from '../flows/shelf.js';
import { chooseSessionModel } from '../review/sessionModel.js';
import { creditHook } from '../budget/credits.js';
import { countCall } from '../models/routing.js';
import { join } from 'node:path';
import { notifyService } from '../notify/register.js';
import { reviewDoneNotice } from '../notify/actions.js';
import { askButtons, askPickText } from '../cockpit/pageAskVscode.js';

const trace = (line: string): void => {
  console.log(line);
  noteToolTrace(line);
};

const report = (what: string) => (err: unknown) => {
  console.log(`[jobs-viewers] ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
};

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface ViewersRegistration {
  prs: PrServices;
  tickets: TicketServices;
}

export function registerViewers(context: vscode.ExtensionContext, sidecar: SidecarManager, _getDegraded: () => DegradedMonitor | undefined): ViewersRegistration | undefined {
  const shared = inboxShared();
  if (!shared) {
    console.log('[jobs-viewers] the Inbox is not registered, so the viewers are not available');
    return undefined;
  }
  const storagePath = context.globalStorageUri.fsPath;
  const cfg = () => vscode.workspace.getConfiguration('jobs');
  const approvals = createViewerApprovals({
    confirm: async (title, detail, label) => (await askButtons(title, [label], { detail })) === label,
    port: getApprovalPort(context),
    autoConfirmTicket: () => cfg().get<boolean>('adhoc.autoConfirmTicket', false) === true,
    trace,
  });

  // FX3: each repo's host comes from its checkout's `git remote get-url origin`, then `jobs.repo`'s host, then the one signed-in gh host.
  const repoHosts = nodeRepoHosts({
    runner: shared.runner,
    roots: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
    routingPaths: () => readRouting().repos.map((r) => r.path),
    configuredRepo: () => readRouting().defaultRepo,
    ghHost: () => shared.defaultHost.current(),
  });
  const resolveHosts = async (): Promise<void> => {
    await shared.defaultHost.resolve();
    await repoHosts.refresh();
  };
  const integration = reviewIntegration({
    sidecar,
    storagePath,
    diffs: new GhPrDiff(shared.runner, shared.cwd),
    siblings: () => (key) => services.actions.siblingsOfKey(key),
    facts: () => (repo, number) => services.actions.reviewFacts(repo, number),
    trace,
  });
  const services = buildPrServices({
    gh: shared.runner,
    cwd: shared.cwd,
    sidecar,
    storagePath,
    tickets: shared.tickets,
    repoNames: () => [readRouting().defaultRepo, ...readRouting().repos.map((r) => r.name)],
    // A bare `owner/name` belongs to the Enterprise host, not github.com (the field 401).
    defaultHost: () => shared.defaultHost.current(),
    hostOf: (name) => repoHosts.hostFor(name),
    onReset: () => repoHosts.reset(),
    report: (e) => resilience.report(e),
    // gh is the transport: the listing is one `gh api graphql` per repo, through github/gh.ts, in the editor too.
    confirm: async () => false,
    approvals,
    seen: new FileSeenStore(storagePath),
    ignores: new FileReReviewIgnores(storagePath),
    feed: () => shared.feedView().prs,
    budget: () => vsCodeBudgetSettings.read(),
    maxContextChars: readContextMaxChars,
    checkout: new CheckoutReader((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)),
    integration,
    research: reviewResearchFor(sidecar, storagePath, trace),
    recheck: (source) => buildRecheckerFor({ gh: shared.runner, cwd: shared.cwd, sidecar, storagePath, source, budget: () => vsCodeBudgetSettings.read(), maxContextChars: readContextMaxChars, prescreen: lightPrescreen({ ask: sidecarRoleAsk(sidecar, { storagePath, budget: () => vsCodeBudgetSettings.read(), maxContextChars: readContextMaxChars }), log: (m) => console.log(m) }) }),
    trace,
    backgroundReview: (key: string, prs: PrCandidate[]) => backgroundReview(key, prs),
    // C3: a ticket with PRs in several repos is reviewed as ONE: a single `Review - <KEY>` chat whose handoff carries every PR. One ledger row for the ticket.
    openUnifiedReview: async (key: string, prs: PrCandidate[]) => {
      // M-6: ONE ledger row per ticket (`agent:review:KEY` is the row id, so a click from a second PR reuses it); `PR-n` has no key, so its row is per PR.
      const L = workLedger();
      const first = prs[0];
      const ref = /^PR-\d+$/.test(key) && first ? { repo: first.repo, number: first.number } : { key };
      const open = 'key' in ref ? L?.openReview(key) : undefined;
      const goal = unifiedGoal(prs);
      let resent = false;
      if (open && reviewInProgress(open, Date.now())) {
        // A click on a review that is
        // running pulls nothing to the front, like Dev: the dispatch holds the job its chat already has. Only a chat that is gone (archived, closed)
        // gets the review again, in the background; Open in chat shows it.
        const out = (await vscode.commands.executeCommand('jobs.dispatchInChat', { kind: 'review', key, goal, chat: true, ...(first ? { repo: first.repo, number: first.number } : {}) })) as { status?: string } | undefined;
        if (out?.status === 'held') return;
        L?.finishDispatch(open.id, 'Its chat no longer held the review, so the review was started again in the background.', false);
        resent = out?.status === 'ok';
      }
      const id = L?.dispatch('review', ref, reviewRowTitle(key, prs));
      try {
        // A review chat that already exists for this ticket keeps its handoff: widen the goal so its context lists every PR.
        masterSession()?.store.update((s) => {
          const h = s.handoffs.find((x) => x.role === 'reviewer' && x.ticket === key);
          if (h) h.goal = goal.slice(0, GOAL_MAX_CHARS);
        });
        // M-5: the chat opens (or is focused) and the review runs INSIDE it; direct drafting is the fallback (handoff/dispatch.ts).
        if (!resent) await vscode.commands.executeCommand('jobs.dispatchInChat', { kind: 'review', key, goal, chat: true, ...(first ? { repo: first.repo, number: first.number } : {}) });
        // The review runs in the chat, so it stays Running (the ticket's group with it) until the chat's verdict is out
        // (WorkLedger.noteReviewStep), then Needs you to validate and post; every PR posted clears it (Watching).
        if (id && 'key' in ref) L?.noteReviewStep(key, 0, `reviewing ${prs.length} pull request${prs.length === 1 ? '' : 's'} in the chat Review - ${key}: ${shortPrList(prs)}`);
        else if (id) L?.finishDispatch(id, `The review of ${prs.length} pull request${prs.length === 1 ? '' : 's'} (${shortPrList(prs)}) is in the chat Review - ${key}. Read the verdict there, then approve or request changes on each.`, true);
      } catch (err) {
        if (id) L?.finishDispatch(id, msg(err), false);
        throw err;
      }
    },
    // A posted review answers the "Review ready" row (from the cockpit, the PRs page or the review chat's jobsPostReview alike): the PR's own
    // agent rows and its ticket's unified row clear, and the PR itself (marked reviewed by PrActions) shows in Watching.
    onPosted: (p) => {
      const L = workLedger();
      if (!L) return;
      const agent = p.kind === 'recheck-post' ? 'check' : 'review';
      L.respondMatching({ repo: p.repo, number: p.number }, agent);
      // The ticket's one review is answered once every PR of the ticket has its review posted, not at the first post.
      if (p.key) {
        const left = (actions.listing?.groups ?? []).flatMap((g) => g.rows).filter((r) => ticketKeyOfPr(r.title, r.headRef) === p.key && actions.needsMyReview(r.repo, r.number) === true);
        if (left.length === 0) L.respondMatching({ key: p.key }, agent);
        else L.noteReviewStep(p.key, 4, `posted on ${shortPrRef(p.repo, p.number)}; ${left.length} still to post`);
      }
    },
  });
  const actions: PrActions = services.actions;
  contributeReload({ prServices: services });
  // ---- The in-depth review (review/deepReview.ts), one per ticket, run in the background --------------------------------------
  const deep = buildDeepReviews(storagePath, sidecar, actions, integration, new GhPrDiff(shared.runner, shared.cwd), (key) => shared.tickets.getTicket(key), join(context.extensionPath, 'agents'));
  setDeepReviewHub(deep);
  const backgroundReview = async (key: string, prs: PrCandidate[]): Promise<{ message: string }> => {
    if (deep.running(key)) return { message: `${progressLine(deep.state(key)!)} A second Review only reports where it is.` };
    // A review the person runs in its chat (asked for explicitly) is not doubled: open that chat.
    const open = /^PR-\d+$/i.test(key) ? undefined : workLedger()?.openReview(key);
    if (open && reviewInProgress(open, Date.now()) && !deep.state(key)) return { message: `The review of ${key} is running in its chat Review - ${key}. Open the chat from the card to follow it.` };
    deep.start(key, prs.map((p) => ({ repo: p.repo, number: p.number, ...(p.title ? { title: p.title } : {}) })));
    return { message: `J.O.B.S reviews ${key} in depth in the background (${shortPrList(prs)}). Nothing is asked until its verdict, which shows on each pull request's card; open the review chat any time.` };
  };
  // ---- the ticket services (the cockpit's) ------------------------------------------------------------------------------------
  const prRows = (): PrRow[] => (actions.listing?.groups ?? []).flatMap((g) => g.rows);
  const linked = (key: string): PrRow[] => TicketActions.linkedFrom(prRows(), key);
  // Backlog refine-first: the per-ticket record, the refiner (built once the Jira writer exists) and the badge the card shows.
  const backlogStore = new FileBacklogStore(storagePath);
  let refiner: BacklogRefiner | undefined;
  const ticketServices = buildTicketServices({
    jiraPort: shared.jira,
    acceptanceField: () => cfg().get<string>('jira.acceptanceCriteriaField'),
    board: shared.board,
    projectKey: () => cfg().get<string>('jira.projectKey', '').trim() || undefined,
    approvals,
    transitions: () => cfg().get<Record<string, string[]>>('jira.transitions', {}),
    memory: new FileTransitionMemory(storagePath),
    chooseTransition: async (key, step, available) =>
      askPickText(
        `Which Jira transition means '${step}' for ${key}? J.O.B.S asks once and remembers.`,
        available.map((t) => t.name),
        { placeholder: 'Nothing is written until you choose.' },
      ),
    linkedPrs: linked,
    refinement: async (key) => {
      await refiner?.sync(key).catch(() => undefined); // an ambiguity answered since is not shown as open
      return badgeOf(backlogStore.get(key));
    },
    development: (key) => {
      const open = linked(key).find((p) => !p.draft) ?? linked(key)[0];
      return open ? { branch: open.headRef, prUrl: open.url } : undefined;
    },
    sidecar,
    storagePath,
    trace,
  });
  const tickets = ticketServices.actions;
  refiner = new BacklogRefiner({
    sidecar,
    storagePath,
    store: backlogStore,
    tickets: shared.tickets,
    approvals,
    jira: ticketServices.jira,
    refineLabel: () => {
      const lc = lifecycleFrom((k) => vscode.workspace.getConfiguration('jobs.po').get(k));
      return lc.mode === 'labels' ? lc.refineByDevs : undefined;
    },
    trace,
    breakage: sidecarBreakage(sidecar, storagePath),
    announce: announceBacklog,
    workspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    budget: () => vsCodeBudgetSettings.read(),
    maxContextChars: readContextMaxChars,
    onQueued: (message) => void vscode.window.showInformationMessage(`J.O.B.S: ${message}`),
    // Stage R (M5): the refine profile's research goes to the PO checker's model prompts.
    research: { sources: () => researchSourcesFor(sidecar, storagePath, trace)('refine') },
  });
  registerBacklog(context, refiner);
  // Stage A: the story, its acceptance criteria and the double-check. The commands are registered by registerAcceptance (extension.ts).
  const acceptance: AcceptanceRuntime = initAcceptance({
    context,
    sidecar,
    jira: shared.jira,
    relatedPrs: (key) => linked(key).map((p) => ({ number: p.number, title: p.title, repo: p.repo, url: p.url })),
    refine: async (key) => {
      await refiner?.sync(key).catch(() => undefined);
      const b = badgeOf(backlogStore.get(key));
      return { state: b.state, open: b.open, label: b.label };
    },
    refiner: () => refiner,
    trace,
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.openPrs', () => vscode.commands.executeCommand('jobs.openCockpit', { filter: 'prs' })),
    vscode.commands.registerCommand('jobs.openTickets', () => vscode.commands.executeCommand('jobs.openCockpit', { filter: 'tickets' })),
    vscode.commands.registerCommand('jobs.tickets.open', (arg?: { key?: string }) => vscode.commands.executeCommand('jobs.cockpit.select', arg?.key ? { key: arg.key } : {})),
    vscode.commands.registerCommand('jobs.prs.open', (arg?: { repo?: string; number?: number }) => vscode.commands.executeCommand('jobs.cockpit.select', arg?.repo && arg.number ? { repo: arg.repo, number: arg.number } : {})),
    vscode.commands.registerCommand('jobs.prs.refresh', () => vscode.commands.executeCommand('jobs.openCockpit', { refresh: true })),
    vscode.commands.registerCommand('jobs.tickets.refresh', () => vscode.commands.executeCommand('jobs.openCockpit', { refresh: true })),
    vscode.commands.registerCommand('jobs.prs.dispatchReview', async (arg?: { repo?: string; number?: number }) => {
      if (!arg?.repo || !arg.number) return { status: 'error', message: 'Needs {repo, number}.' };
      return actions.dispatchReview(arg.repo, arg.number).catch((err: unknown) => ({ status: 'error', message: msg(err) }));
    }),
    // The ticket's in-depth review in the background (`jobs.dispatchInChat {kind: 'review'}` without `chat`, and its fallback):
    // the PRs of `goal`, else `repo`/`number`, else every open PR of the ticket.
    // `ifNone`: the chat's fallback: a review this ticket already has (running or ended) is followed, never started again.
    vscode.commands.registerCommand('jobs.prs.reviewInBackground', async (arg?: { key?: string; goal?: string; repo?: string; number?: number; ifNone?: boolean }) => {
      if (!arg?.key) return { status: 'error', message: 'Needs {key}.' };
      if (arg.ifNone && deep.state(arg.key)) return { status: 'background', message: progressLine(deep.state(arg.key)!) };
      const refs = prRefsOf(arg.goal);
      const listed = refs.length ? refs : arg.repo && arg.number ? [{ repo: arg.repo, number: arg.number }] : TICKET_KEY_RE.test(arg.key) ? await actions.siblingsOfKey(arg.key, { searchMs: tunable('review.siblingSearchMs') }).catch(() => []) : [];
      if (!listed.length) return { status: 'error', message: `No open pull request of ${arg.key} is listed yet. Refresh and try again.` };
      const prs = listed.map((p) => ({ repo: actions.qualifyRepo(p.repo), number: p.number, title: 'title' in p && typeof p.title === 'string' ? p.title : '', headRef: '' }));
      return { status: 'background', ...(await backgroundReview(arg.key, prs)) };
    }),
    // The direct background draft of one PR: the headless path and the fallback of the review chat (M-5).
    vscode.commands.registerCommand('jobs.prs.draftDirect', async (arg?: { repo?: string; number?: number }) => {
      if (!arg?.repo || !arg.number) return { status: 'error', message: 'Needs {repo, number}.' };
      getBudgetHub()?.beginOnce('review', `${arg.repo}#${arg.number}`, arg.repo, true); // A direct draft is recorded too (once: the review dispatch may have begun it)
      return actions.dispatchReview(arg.repo, arg.number, { single: true }).catch((err: unknown) => ({ status: 'error', message: msg(err) }));
    }),
    vscode.commands.registerCommand('jobs.prs.recheck', async (arg?: { repo?: string; number?: number }) => {
      if (!arg?.repo || !arg.number) return { status: 'error', message: 'Needs {repo, number}.' };
      const L = workLedger();
      const id = L?.dispatch('check', { repo: arg.repo, number: arg.number }, `${arg.repo}#${arg.number}`);
      return actions.dispatchRecheck(arg.repo, arg.number).then(
        (out) => (id && L?.finishDispatch(id, out.draftReady ? 'The re-check is drafted. Nothing is posted until you approve.' : out.message, out.status !== 'error'), out),
        (err: unknown) => (id && L?.finishDispatch(id, msg(err), false), { status: 'error', message: msg(err) }),
      );
    }),
  );
  return { prs: services, tickets: ticketServices };
}

/**
 * The in-depth review's ports. Every one is quiet:
 * the research asks nothing (no "Re-index docs?"), the model asks nothing and shows no notice (a missing development model is a reason the
 * review stops on, not a modal), nothing opens a chat. The credit caps and the kill switch still stop it, with the reason in its Activity.
 */
function buildDeepReviews(storagePath: string, sidecar: SidecarManager, actions: PrActions, integration: (pr: { repo: string; number: number; key: string; diff: string; keep?: boolean }) => Promise<IntegrationEvidence>, diffs: PrDiffPort, ticketOf: (key: string) => Promise<{ title: string; description: string }>, agentsDir: string): DeepReviews {
  const dir = join(storagePath, 'deep-review');
  const fileOf = (key: string): string => join(dir, `${key.toUpperCase().replace(/[^A-Z0-9-]/g, '_')}.json`);
  const isPr = (key: string): boolean => /^PR-\d+$/i.test(key);
  const research = reviewResearchFor(sidecar, storagePath, trace, { quiet: true });
  // A keyless PR's review row is per PR (`agent:review:repo#n`); a ticket's is per ticket.
  const firstPr = new Map<string, { repo: string; number: number }>();
  const idOf = (key: string): string | undefined => {
    const L = workLedger();
    if (!L) return undefined;
    const pr = firstPr.get(key.toUpperCase());
    return isPr(key) && pr ? L.agentId('review', pr) : L.agentId('review', { key: key.toUpperCase() });
  };
  return new DeepReviews({
    ticket: async (key, prs) => (isPr(key) && prs[0] ? actions.implicitTicketFor(prs[0].repo, prs[0].number) : ticketOf(key)),
    criteria: async (key, ticket) => {
      // The one assembly the pipeline's checker uses (devagent/pipeline/session.ts `acceptanceFor`); a keyless PR has no service list, and no invented title criterion here.
      const rt = isPr(key) ? undefined : acceptanceRuntime();
      const lines = await acceptanceFor({ criteria: rt ? (k) => rt.service.criteriaFor(k) : undefined }, key, ticket, { titleFallback: false });
      if (lines.length) return lines;
      const implied = /Acceptance criteria:\n([\s\S]*)$/.exec(ticket.description)?.[1] ?? '';
      return [...implied.matchAll(/^- (.+)$/gm)].map((m, n) => `ACC-${n + 1}: ${m[1]}`);
    },
    research: (t) => research(t),
    // The approved plan of J.O.B.S work (run storage); a foreign pull request, or one the listing cannot show to be yours or J.O.B.S's, gets none.
    plan: (key, pr) => planForReview(new FilePlanStore(storagePath), key, pr ? actions.reviewFacts(pr.repo, pr.number).ownership : 'foreign'),
    siblings: async (key) => (await actions.siblingsOfKey(key, { searchMs: tunable('review.siblingSearchMs') }).catch(() => [])).filter((p) => actions.needsMyReview(p.repo, p.number) !== false),
    // The ticket's pull requests already reviewed by the person (no commit since) or theirs: named in the review, not read again
    delivered: async (key) => {
      const me = (actions.listing?.me ?? '').toLowerCase();
      const rows = (actions.listing?.groups ?? []).flatMap((g) => g.rows);
      return (await actions.siblingsOfKey(key, { searchMs: tunable('review.siblingSearchMs') }).catch(() => []))
        .filter((p) => actions.needsMyReview(p.repo, p.number) === false)
        .map((p) => {
          const row = rows.find((r) => r.repo === p.repo && r.number === p.number);
          return { repo: p.repo, number: p.number, ...(p.title ? { title: p.title } : {}), state: row && me && row.author.toLowerCase() === me ? 'your own pull request' : 'already reviewed by you, no commit since' };
        });
    },
    describe: async (pr) => (actions.listing?.groups ?? []).flatMap((g) => g.rows).find((r) => r.repo === pr.repo && r.number === pr.number)?.body,
    diff: (repo, number) => diffs.diff(repo, number),
    integration,
    // PR mode, a read-only session over the kept worktree (review/prSession.ts). The model is the person's Copilot pick; each turn is guarded by, and counted in, the credit budget.
    sessionReview: createPrSessionReviewer({
      model: async ({ repo, number }) => {
        // Review's step pick (repo > All > Default, the Agents screen's select) decides the session's model; `Default` is the person's own Copilot pick. A model that cannot
        // use tools falls back by the same-family rule and the step is said in the Activity (review/sessionModel.ts), never silent.
        const concrete = (await vscode.lm.selectChatModels({ vendor: 'copilot' })).filter((m) => !isAutoModel(m));
        const own = (await selectConcreteModel())?.model;
        const map = parseMap(existsSync(join(storagePath, 'roster-map.json')) ? readFileSync(join(storagePath, 'roster-map.json'), 'utf8') : undefined).map;
        const aliases = [repo, repo.split('/').pop() ?? repo];
        const repoKey = aliases.find((a) => Object.keys(map.repos).some((k) => k.trim().toLowerCase() === a.trim().toLowerCase())) ?? repo;
        // `models` is left out of the resolution on purpose: a pick Copilot no longer offers is judged (and said) by chooseSessionModel, not dropped silently.
        const ofFlow = slotPicks(await new FlowShelf(storagePath).recipe(`${repo}#${number}`, 'review').catch(() => undefined)); // A model chosen on the step of the flow that reviews it
        const slot = resolveSlots({ flow: ofFlow, repo: repoKey, all: parseAllPicks(vscode.workspace.getConfiguration('jobs.agents').get('slots')), map, agents: undefined }).review;
        const asCandidate = (m: vscode.LanguageModelChat) => ({ id: m.id, family: m.family, name: m.name, tools: (m as { capabilities?: { toolCalling?: boolean | number } }).capabilities?.toolCalling });
        const choice = chooseSessionModel({ wanted: slot.modelFrom !== 'default' ? slot.model : undefined, models: concrete.map(asCandidate), current: own ? asCandidate(own) : undefined });
        for (const line of choice.lines) trace(`[jobs-review] ${line}`);
        const chosenModel = choice.id ? (concrete.find((m) => m.id === choice.id) ?? (own?.id === choice.id ? own : undefined)) : undefined;
        if (!chosenModel) return undefined;
        const picked = { model: chosenModel };
        const inner = lmSessionModel(picked.model,new vscode.CancellationTokenSource().token, 'J.O.B.S in-depth review of a pull request (read-only session)');
        return {
          send: async (req) => {
            await creditHook.guard('review');
            const turn = await inner.send(req);
            const input = [req.instructions, ...req.transcript.map((t) => t.text)].join(' ');
            creditHook.record('review', picked.model.id, await countCall({ countTokens: async (t) => picked.model.countTokens(t) }, input, turn.text ?? JSON.stringify(turn.toolCalls)));
            return turn;
          },
        };
      },
      instructions: async () => prModeInstructions(await readFile(join(agentsDir, 'jobs-review.agent.md'), 'utf8').catch(() => '')),
      scan: async (text) => (await sidecar.request<{ found?: boolean }>('review/scanSecrets', { diff: text })).found === true,
      killed: () => (suspendedReason() !== undefined ? 'the kill switch is engaged' : undefined),
      recorder: (key, pr) => new ActionRecorder(nodeRecordFile, join(dir, 'runs', key.toUpperCase().replace(/[^A-Z0-9-]/g, '_'), `${pr.number}`), `${key}-${pr.number}`, 'review'),
      trace,
    }),
    ask: async (prompt) => {
      const services = getModelServices();
      if (!services) throw new Error('the model services are not up yet');
      if (suspendedReason() !== undefined) throw new Error('the kill switch is engaged, so nothing was sent to the model');
      if ((await sidecar.request<{ found?: boolean }>('review/scanSecrets', { diff: prompt })).found === true) throw new Error('a probable secret is in the change, so it was not sent to the model');
      return (await services.provider.requestCompletion({ prompt, modelRole: 'development', noQuestions: true })).text;
    },
    maxChars: readContextMaxChars,
    hold: async (d) => {
      const out = await actions.holdDeepDraft(d);
      if (!out.ok) throw new Error(out.message);
    },
    mark: (key, criteria, verdicts) => {
      if (isPr(key)) return;
      criteriaMarks()?.fromAgent(key, criteriaRows(criteria).map((c) => ({ text: c.text })), verdicts, 'reviewer');
    },
    automatic: () => actions.postAutomatic(),
    post: async (d) => {
      const out = await actions.approveAndPost(d.repo, d.number, d.verdict, { by: 'jobs' });
      if (out.status === 'posted') notifyService()?.raise({ type: 'followup', text: `Review sent for #${d.number}`, tone: 'good_news', autonomous: true });
      return out.status === 'posted' ? `posted by J.O.B.S (autonomous): ${d.verdict === 'approve' ? 'Approve' : 'Request changes'}` : `not posted: ${'message' in out ? out.message : out.status}`;
    },
    ledger: {
      began: (key, prs) => {
        const L = workLedger();
        const first = prs[0];
        if (first) firstPr.set(key.toUpperCase(), { repo: first.repo, number: first.number });
        getBudgetHub()?.beginOnce('review', key, first?.repo, true);
        L?.dispatch('review', isPr(key) && first ? { repo: first.repo, number: first.number } : { key: key.toUpperCase() }, reviewRowTitle(key, prs));
      },
      step: (key, step, line) => {
        const L = workLedger();
        const id = idOf(key);
        if (!L || !id) return;
        if (isPr(key)) L.noteLog(id, `[jobs-review] ${line}`);
        else L.noteReviewStep(key, step, `[jobs-review] ${line}`);
      },
      done: (key, line, result) => {
        const L = workLedger();
        const id = idOf(key);
        if (!L || !id) return;
        if (isPr(key)) L.finishDispatch(id, result, true);
        else L.noteReviewStep(key, 4, `[jobs-review] ${line}`, result);
        // The background review finished: the person is told, as the old path did ("Review draft ready ... approve to post"); autonomous, the post below says it was sent
        const notice = reviewDoneNotice(key, { automatic: actions.postAutomatic(), keyless: isPr(key) });
        if (notice) notifyService()?.raise(notice);
      },
      stopped: (_key, _step, reason) => {
        const id = idOf(_key);
        if (id) workLedger()?.reviewStopped(id, reason);
      },
    },
    save: (state: DeepReviewState) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(fileOf(state.key), JSON.stringify(state), 'utf8');
    },
    load: (key) => {
      try {
        return JSON.parse(readFileSync(fileOf(key), 'utf8')) as DeepReviewState;
      } catch {
        return undefined;
      }
    },
    trace,
  });
}

/**
 * The review row's title. One PR: its own title without the ticket key (the row shows the key). The host-qualified
 * `KEY: host/owner/repo#n` read like a URL and was cut.
 */
export function reviewRowTitle(key: string, prs: readonly { repo: string; number: number; title?: string }[]): string {
  const first = prs[0];
  if (prs.length !== 1 || !first) return `${prs.length} pull requests`;
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const own = (first.title ?? '').replace(new RegExp(`^\\s*\\[?${esc}\\]?\\s*[-:–]?\\s*`, 'i'), '').trim();
  return own || `${first.repo.split('/').slice(-2).join('/')}#${first.number}`;
}
