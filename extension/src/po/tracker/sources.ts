// One read of every tracker source, then `buildTracker`. Every source is a port, so a test passes fakes (tracker.test.ts).
// Also fills the change book (so `keepChange` / `revertChange` can look up what the tracker showed) and raises the "changed by someone" decisions.

import type { WorkRecord } from '../../cockpit/ledger.js';
import type { BatchDraft, PoStatePort } from '../actions/types.js';
import type { ChangeBook } from './changeBook.js';
import { DRAFT_NUMBER_RE, type CreationBook } from './creations.js';
import { changeDecision } from './decisions.js';
import { fetchJiraItems, leftHides, type TrackerContext, type TrackerJiraPort } from './jira.js';
import { agentRunsFromLedger, buildTracker } from './model.js';
import type { AgentRunRecord, TrackerView } from './types.js';
import { incompleteItems } from './incomplete.js';
import type { AcChecker } from '../../research/po/acChecker.js';
import { readWatching, type WatchingDeps } from './watching.js';

export interface TrackerSourcesDeps {
  jira: TrackerJiraPort & WatchingDeps['jira'];
  /** `jobs.po.projects`. */
  projects: () => readonly string[];
  creations: Pick<CreationBook, 'list' | 'createdKeys'>;
  /** The work ledger's records (`workLedger()?.list()`). */
  ledger: () => readonly WorkRecord[];
  context: () => TrackerContext;
  /** The draft book (a batch's items). */
  drafts?: { all(): BatchDraft[] };
  changes?: Pick<ChangeBook, 'setFor'>;
  /** The open PO decisions live here; a change by someone raises one (Keep / Revert) until it is answered. */
  state: Pick<PoStatePort, 'openDecisions' | 'openDecision' | 'resolveDecision'>;
  /** The Watching group: the boards' reads and settings. Absent: no Watching group. */
  watching?: Pick<WatchingDeps, 'boardId' | 'boardOnly' | 'hiddenTypes' | 'trace' | 'textFields'>;
  /** The story checker (the sidecar's `po/detect`): each criterion of an unfinished-looking ticket is judged by it. */
  acChecker?: AcChecker;
  /** Marks ad-hoc ledger work as the PO's. */
  isPoAdhoc?: (r: WorkRecord) => boolean;
  /** The research runs that are going (research/po/service.ts `agentRuns`), as Running rows beside the ledger's agents. */
  research?: () => AgentRunRecord[];
}

export async function readTracker(d: TrackerSourcesDeps): Promise<TrackerView> {
  const projects = d.projects();
  const ctx = d.context();
  const jira = await fetchJiraItems({ jira: d.jira, projects, createdKeys: d.creations.createdKeys(), ctx });
  for (const issue of jira.issues) {
    d.changes?.setFor(issue.key, issue.changes);
    // A change by someone raises a Keep / Revert decision (and drops it when the change is kept, reverted or gone).
    const live = new Set(issue.changes.filter((c) => !ctx.changeKept(issue.key, c.id)).map((c) => c.id));
    for (const c of issue.changes) if (live.has(c.id) && c.field === 'description') d.state.openDecision(changeDecision({ key: issue.key, changeId: c.id, by: c.by, field: c.field, at: c.at }));
    for (const open of d.state.openDecisions(issue.key)) {
      if (open.kind === 'po-change' && !live.has(open.id.split(':').slice(2).join(':'))) d.state.resolveDecision(open.id);
    }
  }
  const backlog = d.watching && projects.length > 0 ? await readWatching({ jira: d.jira, projects, ctx, ...d.watching }) : [];
  const mine = new Set(jira.issues.map((i) => i.key));
  const lc = ctx.lifecycle;
  const incompleteAll = await incompleteItems(backlog, { createdKeys: new Set(d.creations.createdKeys()), passedLabels: [lc.backlogReady], ...(d.acChecker ? { acChecker: d.acChecker } : {}) });
  const incomplete = incompleteAll.filter((x) => !leftHides(x, ctx.leftOf?.(x.key)));
  return buildTracker({
    jira: jira.items.filter((i) => !i.decision),
    decisions: d.state.openDecisions(),
    agents: [...agentRunsFromLedger(d.ledger(), (k) => mine.has(k) || DRAFT_NUMBER_RE.test(k), d.isPoAdhoc), ...(d.research?.() ?? [])],
    creations: d.creations.list(),
    drafts: d.drafts?.all() ?? [],
    backlog,
    incomplete,
    needsSetup: projects.length === 0,
  });
}
