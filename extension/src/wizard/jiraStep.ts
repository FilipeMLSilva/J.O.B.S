// The wizard's Jira part: J.O.B.S talks to Jira over REST itself, so the address check and the proof need no connector.
//  - `detectJiraContext` finds where Jira really answers: the address as typed, and on a not-found or web-page answer once more with
//    the `/jira` context path Data Center often uses. A web page (a proxy or sign-in page) is named as such.
//  - `proveJira` is the test call chain (jira/connection.ts): address and server, token and user, project, fields.
// Pure: the client is a port made per address and token.

import { testJiraConnection } from '../jira/connection.js';
import { JiraApiError, JiraHtmlError } from '../jira/errors.js';
import type { JiraReadPort } from '../jira/types.js';
import type { ProofResult } from './types.js';

/** A Jira client for an address, using the token the wizard holds. Made by the host; tests pass a fake. */
export type JiraFor = (url: string) => JiraReadPort;

export interface JiraContextOutcome {
  /** The address that answered, or the one given when none did. */
  url: string;
  note: { ok: boolean; text: string };
  /** Every address tried, in order. */
  tried: string[];
  /** The last attempt failed with a web page (a proxy / sign-in page, or a wrong context path). */
  html: boolean;
}

const trimSlash = (u: string): string => u.trim().replace(/\/+$/, '');

/** A not-found or a web page: the shape a wrong address produces. */
function wrongAddress(err: unknown): boolean {
  return err instanceof JiraHtmlError || (err instanceof JiraApiError && err.status === 404);
}

export async function detectJiraContext(jiraFor: JiraFor, given: string): Promise<JiraContextOutcome> {
  const base = trimSlash(given);
  const tried: string[] = [];
  const candidates = [base, ...(/\/jira$/i.test(base) ? [] : [`${base}/jira`])];
  let lastError: unknown;
  for (const url of candidates) {
    tried.push(url);
    try {
      await jiraFor(url).serverInfo();
      return {
        url,
        tried,
        html: false,
        note: { ok: true, text: url === base ? `Jira answers at ${url}.` : `Jira answers at ${url}, not at ${base}. The corrected address is used.` },
      };
    } catch (err) {
      lastError = err;
      if (!wrongAddress(err)) break; // a refused token, a refused connection or a certificate: another path cannot fix it
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  return { url: base, tried, html: lastError instanceof JiraHtmlError, note: { ok: false, text: `Jira did not answer at ${tried.join(' or ')}: ${message}` } };
}

/** The Jira proof of the wizard's Jira step, as the step reports it. */
export async function proveJira(jira: JiraReadPort, projectKey?: string): Promise<ProofResult> {
  const base = { stepId: 'jira', proofId: 'jira-list-projects', label: 'Jira' } as const;
  const report = await testJiraConnection(jira, projectKey ?? '');
  if (!report.ok) return { ...base, ok: false, detail: report.steps.find((s) => !s.ok)?.detail ?? 'Jira did not answer.' };
  const me = report.steps.find((s) => s.id === 'myself')?.detail ?? '';
  const project = report.steps.find((s) => s.id === 'project')?.detail ?? '';
  return { ...base, ok: true, detail: `${me}; ${project}` };
}
