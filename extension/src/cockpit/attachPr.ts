// "Attach PR". The person attaches one of their own pull requests to a ticket so it shows as delivered (the ledger's
// delivered-outside sync only settles an EXISTING run record; see attachPr.test.ts for why it did not fire for the field PR).
//
// The cockpit button carries IDs only (`KEY repo#number`, `parseAttachData`), never free text. The attach itself is local (the work ledger). A Jira link is an
// OPTION: it is asked first, with the exact text it will write, and written only after a yes, through the one Jira write funnel (`ports.jiraComment` is the
// funnel's `comment`, supplied by the panel; the client adds the "Written by J.O.B.S" provenance marker). `vscode`-free.

import type { WorkLedger } from './ledger.js';

export interface AttachPrInput {
  key: string;
  repo: string;
  number: number;
  /** Also write a comment with the pull request's link on the ticket (asked first). */
  linkInJira?: boolean;
}

export interface AttachPrFound {
  url: string;
  title: string;
  /** Authored by the signed-in GitHub account. */
  mine: boolean;
  state: 'open' | 'merged' | 'closed';
}

export interface AttachPorts {
  ledger: Pick<WorkLedger, 'attachPr'>;
  /** The pull request by its IDs, from the PR listing J.O.B.S already holds; undefined when it is not there. */
  lookup(repo: string, number: number): AttachPrFound | undefined;
  /** The Jira write funnel's `comment` for this ticket; absent when Jira is not connected. */
  jiraComment?: (key: string, text: string) => Promise<void>;
  /** Asks the person with the exact text; true = yes. Asked only when a Jira link would be written. */
  consent?: (text: string) => Promise<boolean>;
  trace: (line: string) => void;
}

export interface AttachPrResult {
  ok: boolean;
  message: string;
  /** A comment with the link was written on the ticket. */
  linked: boolean;
}

const TICKET_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const REPO = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+){1,2}$/;

/** `KEY repo#number`, the button's data. Undefined for anything else. */
export function parseAttachData(data: string | undefined): { key: string; repo: string; number: number } | undefined {
  const m = /^([A-Z][A-Z0-9_]*-\d+) ([^\s#]+)#(\d+)$/.exec((data ?? '').trim());
  return m ? { key: m[1]!, repo: m[2]!, number: Number(m[3]) } : undefined;
}

/** The text the Jira comment carries, and that the consent shows. */
export function linkText(key: string, found: AttachPrFound): string {
  return `A pull request was attached to ${key}: ${found.url}`;
}

export async function attachPr(input: AttachPrInput, ports: AttachPorts): Promise<AttachPrResult> {
  const { key, repo, number } = input;
  const fail = (message: string): AttachPrResult => ({ ok: false, message, linked: false });
  if (!TICKET_KEY.test(key) || !REPO.test(repo) || !Number.isInteger(number) || number <= 0) return fail('Not attached: the ticket and the pull request must be given by their IDs (for example ABC-123 and owner/repo#45).');
  const found = ports.lookup(repo, number);
  if (!found) return fail(`Not attached: ${repo}#${number} was not found among the pull requests J.O.B.S lists. Refresh the PR list and try again.`);
  if (!found.mine) return fail(`Not attached: ${repo}#${number} is not yours. Only your own pull requests can be attached to a ticket.`);
  if (found.state === 'closed') return fail(`Not attached: ${repo}#${number} is closed without being merged.`);
  const done = ports.ledger.attachPr(key, { repo, number });
  if (!done.ok) return fail(`Not attached: a J.O.B.S run is working on ${key} right now, so it is not changed. Attach the pull request when the run stops.`);
  ports.trace(`[jobs-cockpit] ${key}: ${repo}#${number} attached by hand${done.already ? ' (it already was)' : ''}`);
  if (done.already) return { ok: true, linked: false, message: `${repo}#${number} is already attached to ${key}.` };
  let linked = false;
  let jira = '';
  if (input.linkInJira) {
    if (!ports.jiraComment) jira = ' Jira is not connected, so no link was written there.';
    else {
      const text = linkText(key, found);
      const yes = ports.consent ? await ports.consent(`Write this comment on ${key} in Jira (it is marked as written by J.O.B.S)?\n\n${text}`) : false;
      if (!yes) jira = ' No link was written in Jira.';
      else {
        try {
          await ports.jiraComment(key, text);
          linked = true;
          jira = ` The link is on ${key} in Jira.`;
        } catch (err) {
          jira = ` The Jira link could not be written (${err instanceof Error ? err.message.slice(0, 120) : 'unknown error'}); the pull request is still attached.`;
        }
      }
    }
  }
  return { ok: true, linked, message: `${repo}#${number} is attached to ${key}: it shows as delivered.${jira}` };
}
