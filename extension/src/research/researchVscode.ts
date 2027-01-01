// The editor side of the research step. Builds the source list for a profile from the real sidecar, the workspace and the
// `jobs.reindexDocs` command. Never imported by a test (it needs `vscode`); the logic is in pipelineSources.ts, step.ts and wiring.ts.

import { gitUncommitted } from '../live/gitUncommitted.js';
import * as vscode from 'vscode';
import { flowIsAtWork } from '../autonomy/state.js';
import { askButtons } from '../cockpit/pageAskVscode.js';
import { acceptanceRuntime } from '../acceptance/acceptanceVscode.js';
import { vsCodeAws } from '../aws/vscodeAws.js';
import { confluenceEnvSource, confluenceSecretSource, confluenceTokenPresent } from '../confluence/credentials.js';
import { configuredSpaces, vsCodeConfluence } from '../confluence/vscodeConfluence.js';
import { FileItsmLinkStore, ItsmLinks } from '../itsm/links.js';
import { vsCodeServiceNowQuiet } from '../servicenow/vscodeServiceNow.js';
import type { ConfluenceDevAccess } from './confluenceDevSource.js';
import type { ItsmResearchReader } from './itsmSource.js';
import type { SidecarManager } from '../sidecarManager.js';
import { defaultSources } from './pipelineSources.js';
import type { ResearchProfileId } from './profiles.js';
import { jiraSlot } from './registry.js';
import { reviewResearch } from './reviewResearch.js';
import type { ResearchSource } from './sources.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { GuardedRunner } from '../live/allowList.js';
import { sidecarResearchReport } from './wiring.js';

/** A toast with one action. Resolves true on the action, false when dismissed. It is never awaited by the research step. */
function askToast(question: string, action: string): Promise<boolean> {
  return askButtons(question, [action], { toast: true }).then((picked) => picked === action);
}

/** The source list for one run of `profile`: the Jira source (when registered) first, then the archive and the docs. One docs source per list,
 * but the "ask once per session" memory is kept across runs here, so the question is not repeated for every ticket. */
const askedThisSession = { value: false };

/** The extension context, for the read-only Confluence and ITSM research (their clients need SecretStorage). Set once at activation. */
let editor: vscode.ExtensionContext | undefined;

export function registerResearchEditor(context: vscode.ExtensionContext): void {
  editor = context;
}

function confluenceAccess(context: vscode.ExtensionContext, trace: (line: string) => void): ConfluenceDevAccess {
  return {
    reader: vsCodeConfluence(context, trace),
    spaces: configuredSpaces,
    connected: async () =>
      !!vscode.workspace.getConfiguration('jobs').get<string>('confluence.url')?.trim() &&
      confluenceTokenPresent({ env: confluenceEnvSource(), secret: confluenceSecretSource({ get: async (k) => context.secrets.get(k) }) }),
  };
}

/** ITSM off ("I don't use ITSM") or no address: no client. The quiet client never opens a sign-in. */
function itsmClient(context: vscode.ExtensionContext, trace: (line: string) => void): ItsmResearchReader | undefined {
  if (vscode.workspace.getConfiguration('jobs.itsm').get<boolean>('enabled') === false) return undefined;
  if (!vscode.workspace.getConfiguration('jobs.servicenow').get<string>('url')?.trim() && !process.env.JOBS_SERVICENOW_URL?.trim()) return undefined;
  return vsCodeServiceNowQuiet(context, trace);
}

function itsmLinked(storagePath: string): (jiraKey: string) => string[] {
  return (jiraKey) => {
    const key = jiraKey.toUpperCase();
    return Object.entries(new ItsmLinks(new FileItsmLinkStore(storagePath)).all())
      .filter(([, l]) => l.jira?.toUpperCase() === key)
      .map(([n]) => n);
  };
}

/** `quiet`, for a background review that asks the person nothing before its verdict: the docs source's "Re-index docs?" is not asked. */
export function researchSourcesFor(sidecar: SidecarManager, storagePath: string, trace: (line: string) => void, opts: { quiet?: boolean } = {}) {
  return (profile: ResearchProfileId): ResearchSource[] => {
    const jira = jiraSlot();
    return defaultSources(
      {
        ...(jira ? { jira } : {}),
        sidecar,
        storagePath,
        workspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
        ask: (question, action) => {
          if (opts.quiet || askedThisSession.value) return Promise.resolve(false);
          askedThisSession.value = true;
          // In Flow it is done without the question: it reads files of this PC, costs nothing, and the research goes on beside it
          return flowIsAtWork() ? Promise.resolve(true) : askToast(question, action);
        },
        reindex: () => Promise.resolve(vscode.commands.executeCommand('jobs.reindexDocs')),
        report: sidecarResearchReport(sidecar, storagePath, trace),
        uncommitted: gitUncommitted,
        trace,
        // read-only Dev and Review research (the profile decides which are read).
        aws: vsCodeAws,
        // The GitHub Actions run the ticket links, through gh (its read-only `run view` shapes only)
        gh: () => new GuardedRunner(new NodeCommandRunner()),
        ...(editor ? { confluence: () => (editor ? confluenceAccess(editor, trace) : undefined), itsm: { client: () => (editor ? itsmClient(editor, trace) : undefined), linked: itsmLinked(storagePath) } } : {}),
      },
      profile,
    );
  };
}

const ORIGIN: Record<string, string> = { field: "as written in the ticket's field", description: 'as written in the description', checklist: "from the ticket's checklist", deduced: 'proposed by AI and confirmed by you', code: 'inferred from the code and confirmed by you', fallback: "none written: the ticket's own request" };

/** The `review` profile as a function for the Review dispatch, the review tool and the handoff context. The criteria are Stage A's single assembly. */
export function reviewResearchFor(sidecar: SidecarManager, storagePath: string, trace: (line: string) => void, opts: { quiet?: boolean } = {}) {
  return reviewResearch({
    sources: () => researchSourcesFor(sidecar, storagePath, trace, opts)('review'),
    criteria: async (key) => {
      const rt = acceptanceRuntime();
      if (!rt) return undefined;
      const c = await rt.service.criteriaFor(key);
      return { lines: c.lines, origin: ORIGIN[c.source] ?? c.source };
    },
    trace,
  });
}
