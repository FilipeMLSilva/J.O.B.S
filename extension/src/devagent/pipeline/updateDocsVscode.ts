//

import { existsSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import type { BudgetLimits } from '../../budget/ports.js';
import type { DevAgentUi } from '../engine.js';
import { docsForRepo, type DocsCost } from './docsStep.js';
import { buildDocsClosing } from './docsWiring.js';
import { PipelineGit } from './gitOps.js';
import { commitExample, huskyCommitPattern } from './messages.js';
import type { PipelineSidecar } from './session.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import type { DocsTicketHooks } from './docsTicketVscode.js';

export async function updateDocsAt(
  root: string,
  deps: { sidecar: PipelineSidecar; storagePath: string; trace: (line: string) => void; budget?: () => BudgetLimits; maxContextChars?: () => number | undefined; docsTickets?: DocsTicketHooks },
): Promise<string> {
  if (!isAbsolute(root) || !existsSync(join(root, '.git'))) return `Needs path: the absolute folder of a checkout or worktree (one with .git). '${root}' is not one.`;
  const git = new PipelineGit(new NodeCommandRunner(), root);
  const scope = await git.statusPaths().catch(() => [] as string[]);
  if (scope.length === 0) return `Nothing is changed in ${basename(root)}, so there is nothing to document yet. Call it after your edits, right before the commit.`;
  const docs = buildDocsClosing({ sidecar: deps.sidecar, storagePath: deps.storagePath, ...(deps.budget ? { budget: deps.budget } : {}), ...(deps.maxContextChars ? { maxContextChars: deps.maxContextChars } : {}) });
  // The documents of the files about to be committed are part of the change, so they
  // are written without a question; what it cost is in the trace.
  const confirm = async (cost: DocsCost): Promise<boolean> => {
    deps.trace(`[jobs-docs] ${basename(root)}: the documentation of the ${cost.files.length} changed file(s) is updated as part of the change (~${cost.modelRequests} model request${cost.modelRequests === 1 ? '' : 's'}), no question`);
    return true;
  };
  const out = await docsForRepo({
    key: 'docs',
    git,
    root,
    docs,
    ui: {} as DevAgentUi,
    sidecar: deps.sidecar,
    storagePath: deps.storagePath,
    commitMessage: '',
    commit: false,
    trace: deps.trace,
    scope,
    confirm,
  });
  // The agent writes the commit, so it is told the repository's commit-msg rule (the first commit had failed it).
  const rule = huskyCommitPattern(await git.commitMsgHook().catch(() => undefined));
  const ruleLine = rule ? ` The repository's commit-msg hook requires a message matching ${rule.source} (for example "${commitExample(rule)}").` : '';
  switch (out.kind) {
    case 'no-structure':
      deps.docsTickets?.suggest([{ repo: basename(root), root }], 'this change');
      return `${basename(root)} has no documentation structure, so this commit needs no document. J.O.B.S suggests a documentation ticket to set one up; from then on every commit keeps it up to date.`;
    case 'skipped':
      return `The documentation is up to date (${out.reason}). Commit the change.${ruleLine}`;
    case 'written':
      return `Updated: ${out.files.join(', ')}. Commit these documents in the SAME commit as the change, then push as agreed.${ruleLine}${out.failed.length ? ` These could not be written, so do not push until they are: ${out.failed.join('; ')}.` : ''}`;
    case 'declined':
      return 'The person declined the documentation. It is part of the change in this repository: do not commit or push the change without it. Tell the person.';
    case 'revise':
      return `Sent back: ${out.instructions}`;
    case 'failed':
      return `The documentation could not be updated: ${out.message}. Do not push the change until it is; try again.`;
    case 'committed':
      return `The documentation was committed (${out.sha}).`;
  }
}
