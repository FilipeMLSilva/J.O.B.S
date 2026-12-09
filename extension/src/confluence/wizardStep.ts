// The wizard's Confluence part, mirroring wizard/jiraStep.ts. Pure: the client is a port made per address and token.
//  - `detectConfluenceContext` finds where Confluence really answers: the address as typed, and on a not-found, web-page or redirect answer once
//    more with the `/confluence` context path Data Center often uses (the address plus /confluence, then the site plus /confluence).
//  - `proveConfluence` is the test call chain (connection.ts) as the Confluence step reports it.
//  - 2.4.3 `proveConfluenceAt`: the proof the Confluence step, Verify and the Setup agent's verify run. A wrong saved address that answers with the
//    context path is reported as `corrected` (the caller saves it and says so); an empty address is proposed from the Jira one.
// This is the ONLY way the wizard proves Confluence (the uvx connector is gone from the wizard).

import { JiraApiError, JiraHtmlError } from '../jira/errors.js';
import type { ProofResult } from '../wizard/types.js';
import { testConfluenceConnection } from './connection.js';
import type { ConfluenceReadPort } from './types.js';

export type ConfluenceFor = (url: string) => ConfluenceReadPort;

export interface ConfluenceContextOutcome {
  url: string;
  note: { ok: boolean; text: string };
  tried: string[];
  html: boolean;
}

const trimSlash = (u: string): string => u.trim().replace(/\/+$/, '');
/** A not-found, a web page or a redirect (ConfluenceRedirectError is a ConfluenceHtmlError): the shapes a wrong address produces. */
export const wrongAddress = (err: unknown): boolean => err instanceof JiraHtmlError || (err instanceof JiraApiError && err.status === 404);

/** The addresses to try for a given one: as typed, then with `/confluence` (on the address, then on the site), never on Cloud. */
export function confluenceCandidates(given: string): string[] {
  const base = trimSlash(given);
  if (!base || /\.atlassian\.net/i.test(base) || /\/confluence$/i.test(base)) return base ? [base] : [];
  const out = [base, `${base}/confluence`];
  try {
    const site = `${new URL(base).origin}/confluence`;
    if (!out.includes(site)) out.push(site);
  } catch {
    // not an address: only the first try, which says so
  }
  return out;
}

/** The Confluence address to propose from the Jira one: Cloud keeps it under /wiki, a Jira under /jira suggests /confluence beside it, else the site. */
export function confluenceFromJira(jiraUrl: string): string {
  try {
    const u = new URL(jiraUrl.trim());
    if (u.hostname.endsWith('.atlassian.net')) return `${u.origin}/wiki`;
    return /\/jira\/?$/i.test(u.pathname) ? `${u.origin}/confluence` : u.origin;
  } catch {
    return '';
  }
}

export async function detectConfluenceContext(confluenceFor: ConfluenceFor, given: string): Promise<ConfluenceContextOutcome> {
  const base = trimSlash(given);
  const tried: string[] = [];
  let lastError: unknown;
  for (const url of confluenceCandidates(base)) {
    tried.push(url);
    try {
      await confluenceFor(url).ping();
      return { url, tried, html: false, note: { ok: true, text: url === base ? `Confluence answers at ${url}.` : `Confluence answers at ${url}, not at ${base}. The corrected address is used.` } };
    } catch (err) {
      lastError = err;
      if (!wrongAddress(err)) break;
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  return { url: base, tried, html: lastError instanceof JiraHtmlError, note: { ok: false, text: `Confluence did not answer at ${tried.join(' or ')}: ${message}` } };
}

export async function proveConfluence(c: ConfluenceReadPort, spaceKeys: readonly string[] = []): Promise<ProofResult> {
  const base = { stepId: 'confluence', proofId: 'confluence-list-spaces', label: 'Confluence' } as const;
  const report = await testConfluenceConnection(c, spaceKeys);
  if (!report.ok) return { ...base, ok: false, detail: report.steps.find((s) => !s.ok)?.detail ?? 'Confluence did not answer.' };
  return { ...base, ok: true, detail: `${report.steps.find((s) => s.id === 'myself')?.detail ?? ''}; ${report.steps.find((s) => s.id === 'project')?.detail ?? ''}` };
}

export interface ConfluenceProofOutcome {
  proof: ProofResult;
  /** The address the proof ran against. */
  url: string;
  /** Set when the given address was wrong and this one answers instead: the caller saves it. */
  corrected?: string;
}

/**
 * Prove Confluence at an address, healing a wrong one: the address is pinged first, and when it is a wrong address (a web page, a redirect, a
 * not-found) the context path is tried; one that answers is proved and returned as `corrected`. An empty address is proposed from the Jira one.
 */
export async function proveConfluenceAt(confluenceFor: ConfluenceFor, given: string, spaceKeys: readonly string[] = [], jiraUrl = ''): Promise<ConfluenceProofOutcome> {
  const base = trimSlash(given) || confluenceFromJira(jiraUrl);
  if (!base) return { url: '', proof: { stepId: 'confluence', proofId: 'confluence-list-spaces', label: 'Confluence', ok: false, detail: 'No Confluence address is set (jobs.confluence.url).' } };
  const found = await detectConfluenceContext(confluenceFor, base);
  const url = found.note.ok ? found.url : base;
  const proof = await proveConfluence(confluenceFor(url), spaceKeys);
  return { url, proof, ...(found.note.ok && url !== trimSlash(given) ? { corrected: url } : {}) };
}
