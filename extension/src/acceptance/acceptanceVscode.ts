// The editor side of Stage A: one acceptance runtime for the whole extension (the Ticket Viewer builds it, the commands and Stage U's
// cockpit use it). Never imported by a test (it needs `vscode`); the logic is extract.ts, story.ts, doubleCheck.ts, service.ts, wiring.ts.
//
// Commands (all read-only until a person approves a write; each returns its data so the cockpit and scripts can call them):
//   jobs.ticket.story {key}            the ticket's story: summary, type, status, reporter, description, criteria with source tags, hints
//   jobs.ticket.criteria {key}         the Criteria tab's data
//   jobs.ticket.confirmCriteria {key}  the person confirms the proposed / code-inferred criteria kept for the ticket (only then does the pipeline's checker use them)
//   jobs.ticket.proposeCriteria {key}  the summary model proposes criteria for a ticket that has none (one model request)
//   jobs.ticket.doubleCheck {key}      "Double-check before starting"; {force: true} ignores the cache
//   jobs.ticket.postQuestions {key}    "Post questions to Jira...": asks first, then comments the double-check's questions

import * as vscode from 'vscode';
import { BacklogRefiner } from '../backlog/refiner.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import type { JiraReadPort } from '../jira/types.js';
import { readContextMaxChars } from '../live/settings.js';
import { sidecarRoleAsk } from '../models/ask.js';
import type { SidecarManager } from '../sidecarManager.js';
import { sidecarBreakage } from '../viewers/services.js';
import { firstJsonObject } from '../viewers/modelAsk.js';
import { keywordsOf, runDoubleCheck, storyHash, type DoubleCheckResult, type RelatedPr } from './doubleCheck.js';
import { FileConfirmedStore } from './confirmed.js';
import { AcceptanceService } from './service.js';
import { buildTicketStory, type CriteriaTabData, type RefineInfo, type TicketStory } from './story.js';
import { FileDoubleCheckCache, codeIntentSource, gitCodeLook, roleDeducer, roleDoubleCheckModel } from './wiring.js';

export interface AcceptanceDeps {
  context: vscode.ExtensionContext;
  sidecar: SidecarManager;
  jira: JiraReadPort;
  /** Open pull requests that name the ticket. */
  relatedPrs: (key: string) => RelatedPr[];
  /** The refine-first badge of the ticket. */
  refine: (key: string) => Promise<RefineInfo | undefined>;
  /** The backlog refiner, once it exists (it is built after the ticket services). */
  refiner: () => BacklogRefiner | undefined;
  trace: (line: string) => void;
}

export interface AcceptanceRuntime {
  service: AcceptanceService;
  /** `doubleCheck`: a result to show even if it is not cached (a degraded one is never cached). */
  story(key: string, options?: { deduce?: boolean; doubleCheck?: DoubleCheckResult }): Promise<TicketStory>;
  criteria(key: string, options?: { deduce?: boolean; doubleCheck?: DoubleCheckResult }): Promise<CriteriaTabData>;
  doubleCheck(key: string, options?: { force?: boolean }): Promise<DoubleCheckResult>;
  /** The person confirms the proposed criteria; only then does the pipeline's checker verify them. */
  confirmCriteria(key: string): ReturnType<AcceptanceService['confirm']>;
  /** `text`: the questions the person is looking at (the panel's own result); without it the last check of the story as it is now. */
  postQuestions(key: string, text?: string): Promise<{ status: string; message: string }>;
}

let runtime: AcceptanceRuntime | undefined;

export function acceptanceRuntime(): AcceptanceRuntime | undefined {
  return runtime;
}

/** The criteria service as the review engine's `criteria` dependency (`acceptanceFor` falls back to the ticket text when it is not up). */
export async function criteriaForReview(key: string): Promise<{ lines: string[] }> {
  if (!runtime) throw new Error('the acceptance service is not up');
  return runtime.service.criteriaFor(key);
}

export function initAcceptance(deps: AcceptanceDeps): AcceptanceRuntime {
  if (runtime) return runtime;
  const { context, sidecar, jira, trace } = deps;
  const storagePath = context.globalStorageUri.fsPath;
  const role = sidecarRoleAsk(sidecar, { storagePath, budget: () => vsCodeBudgetSettings.read(), maxContextChars: readContextMaxChars });
  const workspace = (): string | undefined => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const codeLook = gitCodeLook(workspace);
  const cache = new FileDoubleCheckCache(storagePath);
  const breakage = sidecarBreakage(sidecar, storagePath);
  const service = new AcceptanceService({
    jira,
    configuredField: () => vscode.workspace.getConfiguration('jobs').get<string>('jira.acceptanceCriteriaField'),
    deducer: roleDeducer(role, trace),
    codeIntent: (issue) => codeIntentSource(issue, deps.relatedPrs(issue.key), codeLook, keywordsOf({ summary: issue.summary, description: issue.description, criteria: [] })),
    confirmed: new FileConfirmedStore(storagePath),
    trace,
  });

  const story = async (key: string, options: { deduce?: boolean; doubleCheck?: DoubleCheckResult } = {}): Promise<TicketStory> => {
    const { read, acc } = await service.acceptance(key, options.deduce ? { deduce: true } : {});
    const relatedPrs = deps.relatedPrs(key);
    const hash = storyHash({ summary: read.issue.summary, description: read.issue.description, criteria: acc.items });
    const refine = await deps.refine(key).catch(() => undefined);
    const doubleCheck = options.doubleCheck ?? cache.get(key, hash);
    return buildTicketStory(read.issue, acc, { ...(refine ? { refine } : {}), relatedPrs, ...(doubleCheck ? { doubleCheck } : {}) });
  };

  runtime = {
    service,
    story,
    criteria: async (key, options) => (await story(key, options)).criteria,
    confirmCriteria: (key) => service.confirm(key),
    doubleCheck: async (key, options = {}) => {
      const input = await service.doubleCheckStory(key, deps.relatedPrs(key));
      return runDoubleCheck(
        input,
        {
          checker: { find: async (k, text) => deps.refiner()?.findAmbiguities(k, text) },
          code: codeLook,
          model: roleDoubleCheckModel(role),
          cache,
          report: async (reason) => {
            trace(`[jobs-acceptance] double-check ${key}: fell back (${reason})`);
            await breakage('acceptance-check', 'scan').catch(() => undefined);
          },
          trace,
          json: firstJsonObject,
        },
        options,
      );
    },
    postQuestions: async (key, text) => {
      const given = text?.trim() ? { questionsComment: text } : undefined;
      const hit = given ?? cache.get(key, storyHash(await service.doubleCheckStory(key, [])));
      if (!hit || hit.questionsComment.trim() === '') return { status: 'nothing', message: `There are no double-check questions on ${key} to post. Run the double-check first.` };
      const refiner = deps.refiner();
      if (!refiner) return { status: 'refused', message: 'Posting is not available yet: the backlog refinement has not started.' };
      const out = await refiner.postDoubleCheckQuestions(key, hit.questionsComment);
      return out.status === 'written' ? { status: 'written', message: `Posted the double-check's questions on ${key}.` } : out;
    },
  };
  return runtime;
}

/** Registers the commands. The runtime itself is built by the Ticket Viewer (`initAcceptance`); until then a command says so. */
export function registerAcceptance(context: vscode.ExtensionContext): void {
  const need = (): AcceptanceRuntime => {
    if (!runtime) throw new Error('J.O.B.S is still starting; open the Tickets page or try again in a moment.');
    return runtime;
  };
  const keyOf = (arg: unknown): string => {
    const key = typeof arg === 'string' ? arg : (arg as { key?: unknown } | undefined)?.key;
    if (typeof key !== 'string' || !/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) throw new Error('A ticket key like ABC-123 is needed.');
    return key;
  };
  const opt = (arg: unknown): { deduce?: boolean; force?: boolean } => {
    const o = (arg && typeof arg === 'object' ? arg : {}) as { deduce?: unknown; force?: unknown };
    return { ...(o.deduce === true ? { deduce: true } : {}), ...(o.force === true ? { force: true } : {}) };
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.ticket.story', (arg?: unknown) => need().story(keyOf(arg), opt(arg))),
    vscode.commands.registerCommand('jobs.ticket.criteria', (arg?: unknown) => need().criteria(keyOf(arg), opt(arg))),
    vscode.commands.registerCommand('jobs.ticket.proposeCriteria', (arg?: unknown) => need().criteria(keyOf(arg), { deduce: true })),
    vscode.commands.registerCommand('jobs.ticket.doubleCheck', (arg?: unknown) => need().doubleCheck(keyOf(arg), opt(arg))),
    vscode.commands.registerCommand('jobs.ticket.confirmCriteria', async (arg?: unknown) => {
      const key = keyOf(arg);
      const out = await need().confirmCriteria(key);
      void vscode.window.showInformationMessage(
        out.status === 'confirmed'
          ? `J.O.B.S: ${out.count} criteria on ${key} are confirmed. The pipeline's checker now verifies them.`
          : out.status === 'nothing'
            ? `J.O.B.S: there are no proposed or inferred criteria on ${key} to confirm (or the ticket changed since they were proposed).`
            : 'J.O.B.S: confirming criteria is not available yet.',
      );
      return out;
    }),
    vscode.commands.registerCommand('jobs.ticket.postQuestions', async (arg?: unknown) => {
      const a = arg && typeof arg === 'object' ? (arg as { text?: unknown }) : {};
      const out = await need().postQuestions(keyOf(arg), typeof a.text === 'string' ? a.text : undefined);
      void vscode.window.showInformationMessage(`J.O.B.S: ${out.message}`);
      return out;
    }),
  );
}
