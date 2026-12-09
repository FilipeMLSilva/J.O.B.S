//

import type { DocsOutcome } from '../devagent/pipeline/docsStep.js';

export interface CloseoutPorts {
  /** Files not committed in the checkout (`git status`). */
  uncommitted(): Promise<string[]>;
  /** The repository's configured checks, in the checkout. */
  checks(): Promise<{ ok: true; text: string } | { ok: false; detail: string }>;
  /** The files the work changes against its default branch. */
  changed(): Promise<string[]>;
  /** The docs step on those files, committing the documents on their own. */
  docs(scope: string[]): Promise<DocsOutcome>;
  /** No documentation structure: the documentation ticket is suggested. */
  suggestDocsTicket(): void;
}

export type CloseoutResult = { ok: true; note: string } | { ok: false; reason: string };

export async function closeOut(key: string, ports: CloseoutPorts): Promise<CloseoutResult> {
  const dirty = await ports.uncommitted();
  if (dirty.length > 0) {
    const list = dirty.slice(0, 3).join(', ') + (dirty.length > 3 ? `, and ${dirty.length - 3} more` : '');
    return { ok: false, reason: `${dirty.length} file(s) are not committed (${list}), so nothing was pushed: only committed work goes out, and the documentation commit must hold documents only. Commit the work in its chat (or stash what is not part of it), then Resume.` };
  }
  const checks = await ports.checks();
  if (!checks.ok) return { ok: false, reason: `The checks of ${key} failed, so nothing was pushed. ${checks.detail.slice(0, 800)}\nFix it in the work's chat, commit, then Resume.` };
  const out = await ports.docs(await ports.changed());
  switch (out.kind) {
    case 'no-structure':
      ports.suggestDocsTicket();
      return { ok: true, note: `Checks: ${checks.text}. No documentation structure in this repository, so no document was needed; a documentation ticket was suggested.` };
    case 'skipped':
      return { ok: true, note: `Checks: ${checks.text}. Documentation: ${out.reason}.` };
    case 'committed':
    case 'written':
      if (out.failed.length > 0) return { ok: false, reason: `Some documents of ${key} could not be written (${out.failed.join('; ')}), so nothing was pushed: a pull request opens only with its documentation up to date. Resume tries again.` };
      return { ok: true, note: `Checks: ${checks.text}. Documentation updated: ${out.files.join(', ')}.` };
    case 'declined':
    case 'revise':
      return { ok: false, reason: `The documentation of ${key} is part of the change and was declined, so nothing was pushed and no pull request was opened. Resume asks again.` };
    case 'failed':
      return { ok: false, reason: `The documentation of ${key} could not be updated (${out.message}), so nothing was pushed: a pull request opens only with its documentation up to date. Resume tries again.` };
  }
}
