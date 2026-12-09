// E7: the pluckable behaviours an automation can run. Each is flagged for
// whether it writes. A writing action raises the approval popup at run time,
// whatever the trigger; the flag lives here, in one table, so the engine, the
// quick picks and the workflow compiler cannot disagree about it.
// Free of `vscode`.

export interface ActionDef {
  /** The behaviour name. Also the headless CLI name: `jobs run <id>`. */
  id: string;
  label: string;
  /** True when it posts, writes to Jira, pushes, merges or starts a ticket run. */
  writes: boolean;
  /** True when it costs a model call, so the budget guard is consulted first. */
  costsModelCall: boolean;
  /** The E1 language-model tool that implements a read-only action, when there is one. */
  lmTool?: string;
  /** Parameters the action takes, as `--flag` names. */
  params: string[];
}

export const ACTIONS: readonly ActionDef[] = [
  { id: 'fetch-jira-tickets', label: 'Fetch my Jira tickets / refresh the inbox', writes: false, costsModelCall: false, lmTool: 'jobs_inbox', params: [] },
  { id: 'review-draft', label: 'Draft a PR review (nothing is posted)', writes: false, costsModelCall: true, lmTool: 'jobs_reviewDraft', params: ['repo', 'pr', 'ticket'] },
  { id: 'secret-scan', label: 'Secret scan of a diff', writes: false, costsModelCall: false, lmTool: 'jobs_secretScan', params: ['diff'] },
  { id: 'docs-search', label: 'Search the docs', writes: false, costsModelCall: false, lmTool: 'jobs_docsSearch', params: ['query'] },
  { id: 'story-check', label: 'Check a story', writes: false, costsModelCall: true, lmTool: 'jobs_storyCheck', params: ['story'] },
  { id: 'standup-summary', label: 'Standup summary', writes: false, costsModelCall: false, params: ['period'] },
  { id: 'archive-search', label: 'Search the archive', writes: false, costsModelCall: false, lmTool: 'jobs_archiveSearch', params: ['query'] },
  { id: 'run-ticket', label: 'Run a ticket (writes: opens a PR)', writes: true, costsModelCall: true, params: ['ticket'] },
  { id: 'log-work', label: 'Log work to Jira (writes)', writes: true, costsModelCall: false, params: ['period'] },
  { id: 'post-review', label: 'Post an approved PR review (writes)', writes: true, costsModelCall: false, params: [] },
  { id: 'jira-write', label: 'Write to Jira (writes)', writes: true, costsModelCall: false, params: ['ticket'] },
];

export function actionById(id: string): ActionDef | undefined {
  return ACTIONS.find((a) => a.id === id);
}
