// The one place a worklog entry is written to Jira (the design notes C6).
// Two guarantees, each structural:
//
//  1. Approval. `post` takes an `ApprovedWorklog`, a branded type whose only
//     producer is `StandupEngine.postApproved`, which builds it from the
//     sidecar's `standup/authorized` answer (an answered "log" popup in the
//     decision ledger). There is no other way to obtain one.
//  2. Provenance (D3). The write goes through J.O.B.S's own Jira client, so
//     the worklog comment always carries the "Written by J.O.B.S - run <id>"
//     marker (wiki format).
//
// Free of `vscode`; tested with fakes (standup/engine.test.ts).

import type { JiraPort } from '../jira/types.js';
import type { ApprovedWorklog, WorklogWriter } from './ports.js';
import { jiraWrites } from '../jira/writeFunnel.js';

export class JiraWorklogWriter implements WorklogWriter {
  constructor(private readonly jira: JiraPort) {}

  async write(entry: ApprovedWorklog): Promise<void> {
    await jiraWrites(this.jira).worklog(entry.key, { timeSpent: entry.timeSpent, comment: entry.comment, started: entry.startedIso }, { runId: entry.runId });
  }
}
