// The ways a Jira call fails, each with the sentence a person needs.
// Ported from ankitpokhrel/jira-cli pkg/jira/client.go (the `Errors` body and `ErrUnexpectedResponse`). Copyright (c) 2022 Ankit Pokhrel, MIT: see THIRD-PARTY-NOTICES.

import type { JiraTransition } from './types.js';

/** Jira's JSON error body. */
export interface JiraErrorBody {
  errorMessages?: string[];
  errors?: Record<string, string>;
  warningMessages?: string[];
}

/** The body as one line, like jira-cli's `Errors.String`, shortened. */
export function describeErrorBody(body: JiraErrorBody): string {
  const lines = [...(body.errorMessages ?? []), ...Object.entries(body.errors ?? {}).map(([k, v]) => `${k}: ${v}`)];
  return lines.join('; ').slice(0, 400);
}

export function parseErrorBody(text: string): JiraErrorBody {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' ? (v as JiraErrorBody) : {};
  } catch {
    return {};
  }
}

export class JiraNotConfigured extends Error {
  constructor(what: 'url' | 'token') {
    super(
      what === 'url'
        ? 'Jira is not set up: no address. Set jobs.jira.url (for example https://jira.example.test, with any context path such as /jira), or run the J.O.B.S setup wizard.'
        : 'Jira is not set up: no personal access token. Run "J.O.B.S: Set Jira token", or put the token in the JOBS_JIRA_PAT environment variable.',
    );
    this.name = 'JiraNotConfigured';
  }
}

/** HTTP 401. */
export class JiraAuthError extends Error {
  constructor(
    readonly host: string,
    detail = '',
  ) {
    super(`HTTP 401: ${host} refused the Jira token${detail ? ` (${detail})` : ''}. It may have expired, been revoked, or personal access tokens may be turned off by an administrator. Create a new one in Jira (profile, Personal Access Tokens) and store it again.`);
    this.name = 'JiraAuthError';
  }
}

/** A login that wants a CAPTCHA (Data Center locks token logins after failures): only a person in a browser can clear it. */
export class JiraCaptchaError extends Error {
  constructor(readonly host: string) {
    super(`${host} wants a CAPTCHA answered before it accepts the token again. Sign in to Jira once in a browser, then try again.`);
    this.name = 'JiraCaptchaError';
  }
}

/** HTTP 403 that is not a rate limit. */
export class JiraForbiddenError extends Error {
  constructor(
    readonly host: string,
    detail: string,
  ) {
    super(`HTTP 403: ${host} does not allow this${detail ? ` (${detail})` : ''}. The token's user may lack the permission for this project or action.`);
    this.name = 'JiraForbiddenError';
  }
}

/** Any other non-2xx answer, with Jira's own error text. */
export class JiraApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: JiraErrorBody,
    what: string,
  ) {
    super(`HTTP ${status}${what ? ` ${what}` : ''}${describeErrorBody(body) ? `: ${describeErrorBody(body)}` : ''}`);
    this.name = 'JiraApiError';
  }
}

/** The web page a proxy, a login portal or a wrong context path gives instead of Jira's JSON. */
export class JiraHtmlError extends Error {
  constructor(
    readonly host: string,
    readonly status: number,
  ) {
    super(
      `${host} answered with a web page instead of JSON (HTTP ${status}). Either a proxy, a VPN portal or a single-sign-on page is in the way (sign in there in a browser, or set http.proxy), ` +
        `or the Jira address is wrong: check the context path (for example https://${host}/jira) in jobs.jira.url.`,
    );
    this.name = 'JiraHtmlError';
  }
}

/** HTTP 200 whose body was not JSON (the field case: a search that answered with text). */
export class JiraNotJsonError extends Error {
  constructor(
    readonly host: string,
    readonly status: number,
    sample: string,
  ) {
    super(`${host} answered HTTP ${status} but the body was not JSON (it began: "${sample.replace(/\s+/g, ' ').slice(0, 60)}"). A proxy or a gateway may be rewriting the answer.`);
    this.name = 'JiraNotJsonError';
  }
}

/** A transition NAME the ticket's workflow does not offer right now. Carries what it does offer, so the caller can ask once (the h13 path). */
export class UnknownTransitionError extends Error {
  constructor(
    readonly key: string,
    readonly wanted: string,
    readonly available: readonly JiraTransition[],
  ) {
    super(`${key} has no transition named '${wanted}' right now. Jira offers: ${available.map((t) => t.name).join(', ') || 'none'}.`);
    this.name = 'UnknownTransitionError';
  }
}
