// D3 (the design notes Stage D): "provenance marker on everything written to
// Jira or Confluence -- 100% of writes marked". This file is the single
// definition of the marker. Every write path routes its body through
// `markWrite` (or wraps its MCP caller in `ProvenanceMcpCaller`, guarded.ts);
// provenance.guard.test.ts fails when a write path exists that does not.
//
// Pure: no vscode, no network, no clock. The marker carries only the run id,
// never ticket text, so it is safe to put in front of a company system.

import { assertNoSpend } from '../itsm/spendGuard.js';

/** `plain`: for plain-text fields such as ServiceNow comments and work notes, which show markup literally. */
export type MarkerFormat = 'markdown' | 'jira' | 'html' | 'plain';

export const PROVENANCE_TEXT = 'Written by J.O.B.S';

const RUN_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** Matches a marker in any of the three formats. */
const MARKER_RE = /Written by J\.O\.B\.S — run [A-Za-z0-9_.-]{1,64}/;

export function assertRunId(runId: string | undefined): string {
  if (runId === undefined || !RUN_ID_RE.test(runId)) {
    throw new Error('refused: a write to Jira/Confluence needs a run id (letters, digits, _ . - only) for its provenance marker');
  }
  return runId;
}

/** The footer text for one run, in the markup of the target system. */
export function provenanceMarker(runId: string, format: MarkerFormat = 'markdown'): string {
  const line = `${PROVENANCE_TEXT} — run ${assertRunId(runId)}`;
  switch (format) {
    case 'jira':
      return `----\n_${line}_`;
    case 'html':
      return `<hr/><p><em>${line}</em></p>`;
    case 'plain':
      return `--\n${line}`;
    default:
      return `---\n_${line}_`;
  }
}

/** The provenance footer at the very end of a text (any format), removed; the rest is returned as it was. Never part of a ticket's content. */
const MARKER_TAIL = /\n*(?:-{3,}\n)?(?:<hr\/>)?(?:<p>)?_?(?:<em>)?Written by J\.O\.B\.S — run [A-Za-z0-9_.-]{1,64}(?:<\/em><\/p>)?_?\s*$/;
export function stripProvenanceMarker(text: string): string {
  return text.replace(MARKER_TAIL, '');
}

/** What stands after the marker: text a person added under what J.O.B.S wrote. Empty when there is none. */
export function afterProvenanceMarker(text: string): string {
  const m = MARKER_RE.exec(text);
  return m ? text.slice(m.index + m[0].length).replace(/^(?:_|<\/em>|<\/p>)+/, '').replace(/<!-- jobs:updates -->[\s\S]*?<!-- \/jobs:updates -->/, '').trim() : '';
}

export function hasProvenanceMarker(text: string): boolean {
  return MARKER_RE.test(text);
}

/** Append the marker to `body` (idempotent: an already-marked body is returned unchanged). */
export function markWrite(body: string, runId: string, format: MarkerFormat = 'markdown'): string {
  // Hardline (Enforce): every text J.O.B.S writes to a ticket system, a pull request or ServiceNow carries this marker, so this is the one place all of
  // them pass: spend and the remaining budget are never written (itsm/spendGuard.ts). Throws SpendInTextError; nothing is sent.
  assertNoSpend({ 'text to write': body });
  const marker = provenanceMarker(runId, format);
  if (hasProvenanceMarker(body)) {
    return body;
  }
  return body.length === 0 ? marker : `${body.replace(/\s+$/, '')}\n\n${marker}`;
}
