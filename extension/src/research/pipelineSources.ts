// The ONE place the research sources are listed. Every consumer (the Dev pipeline, the refine step, the Review dispatch)
// calls `defaultSources(deps, profile)`; nothing else builds a source list.
//
// REGISTRATION SLOT FOR THE JIRA SOURCE: pass `jira: jiraContextSource(...)` in `deps` (see `PipelineSourceDeps.jira`). It is the first
// source in the list, and the profile's `sources` decide which of its blocks (comments, links, sub-tasks, attachments) are kept.
// The step works with no Jira source: it then has archive and docs only. No `vscode` import.

import type { DocsSidecar } from '../docs/ports.js';
import { createArchiveSource } from './archiveSource.js';
import { createActionsSource } from './actionsSource.js';
import { createAwsSource, type AwsLike } from './awsSource.js';
import type { CommandRunner } from '../wizard/ports.js';
import { createConfluenceDevSource, type ConfluenceDevAccess } from './confluenceDevSource.js';
import { createDocsSource } from './docsSource.js';
import { createItsmSource, type ItsmResearchReader } from './itsmSource.js';
import type { ResearchSidecar } from './ports.js';
import { resolveProfile, type ResearchProfile, type ResearchProfileId } from './profiles.js';
import type { ResearchSource } from './sources.js';

export interface PipelineSourceDeps {
  /** <<< REGISTRATION SLOT: the Jira source (`jiraContextSource`, source id `jira-context`). Absent = no Jira research. >>> */
  jira?: ResearchSource;
  /** Any further source, appended after the built-in ones. */
  extra?: readonly ResearchSource[];
  sidecar: ResearchSidecar & DocsSidecar;
  storagePath: string;
  workspaceRoot: () => string | undefined;
  /** Non-blocking question (a toast with an action); resolves true on a yes. */
  ask: (question: string, action: string) => Promise<boolean>;
  /** The existing `jobs.reindexDocs`. */
  reindex: () => Promise<unknown>;
  /** A sanitised one-line report of a source failure (once per episode per source). */
  report: (what: string) => void;
  /** Is this file changed and not committed? (docs hits from such files are left out; absent: no check). */
  uncommitted?: (absPath: string) => Promise<boolean>;
  trace?: (line: string) => void;
  /** read-only Dev research (each built only when the profile lists it; absent: not read). The AWS CLI while `jobs.aws.enabled` is on. */
  aws?: () => AwsLike | undefined;
  /** The Confluence reader, `jobs.confluence.spaces` and whether a token is set. */
  confluence?: () => ConfluenceDevAccess | undefined;
  /** The ServiceNow reader (one that never opens a sign-in) and the ITSM numbers linked to a Jira key. */
  itsm?: { client: () => ItsmResearchReader | undefined; linked?: (jiraKey: string) => readonly string[] };
  /** The guarded runner `gh run view` goes through (read-only), for the GitHub Actions run a ticket links. */
  gh?: () => CommandRunner | undefined;
}

/** One docs source per session keeps its "ask once" memory; the archive source is stateless but keeps its episode. Built per profile. */
export function defaultSources(deps: PipelineSourceDeps, profile: ResearchProfile | ResearchProfileId = 'dev'): ResearchSource[] {
  const p = typeof profile === 'string' ? resolveProfile(profile) : profile;
  const list: ResearchSource[] = [];
  if (deps.jira) list.push(deps.jira);
  if (p.sources.includes('archive')) {
    list.push(
      createArchiveSource({
        sidecar: deps.sidecar,
        storagePath: deps.storagePath,
        report: deps.report,
        options: { ...p.archive, terms: p.terms.archive },
      }),
    );
  }
  if (p.sources.includes('docs')) {
    list.push(
      createDocsSource({
        sidecar: deps.sidecar,
        storagePath: deps.storagePath,
        workspaceRoot: deps.workspaceRoot,
        ask: deps.ask,
        reindex: deps.reindex,
        report: deps.report,
        options: { ...p.docs, terms: p.terms.docs },
        ...(deps.uncommitted ? { uncommitted: deps.uncommitted } : {}),
        ...(deps.trace ? { trace: deps.trace } : {}),
      }),
    );
  }
  const opt = deps.trace ? { trace: deps.trace } : {};
  if (deps.confluence && p.sources.includes('confluence')) list.push(createConfluenceDevSource({ confluence: deps.confluence, report: deps.report, ...opt }));
  if (deps.itsm && p.sources.includes('itsm')) list.push(createItsmSource({ client: deps.itsm.client, ...(deps.itsm.linked ? { linked: deps.itsm.linked } : {}), report: deps.report, ...opt }));
  if (deps.aws && p.sources.includes('aws')) list.push(createAwsSource({ aws: deps.aws, report: deps.report, ...opt }));
  if (deps.gh && p.sources.includes('actions')) list.push(createActionsSource({ gh: deps.gh, report: deps.report, ...opt }));
  list.push(...(deps.extra ?? []));
  return list;
}
