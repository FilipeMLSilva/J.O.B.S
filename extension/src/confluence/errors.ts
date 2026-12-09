// The ways a Confluence call fails. They are the SAME classes the Jira wrapper throws (jira/errors.ts): each one here extends its Jira twin,
// so `instanceof JiraAuthError` etc. holds and configuration tooling written for Jira catches Confluence failures too. The sentence is
// Confluence's own, and every class carries confluence-cli's error code (AUTH_FAILED / NOT_FOUND / VALIDATION / API_ERROR / NETWORK).
// The code set follows pchuri/confluence-cli (MIT, Copyright (c) 2025 Confluence CLI Contributors: see THIRD-PARTY-NOTICES).

import { HttpNetworkError } from '../github/http.js';
import { JiraApiError, JiraAuthError, JiraCaptchaError, JiraForbiddenError, JiraHtmlError, JiraNotConfigured, JiraNotJsonError, type JiraErrorBody } from '../jira/errors.js';

export type ConfluenceErrorCode = 'AUTH_FAILED' | 'NOT_FOUND' | 'VALIDATION' | 'API_ERROR' | 'NETWORK';

/** Confluence's JSON error body (`{ statusCode, message, reason, data: { errors: [{ message: { translation } }] } }`) as the Jira body shape. */
export function parseConfluenceErrorBody(text: string): JiraErrorBody {
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    if (!v || typeof v !== 'object') return {};
    const msgs: string[] = [];
    if (typeof v.message === 'string' && v.message) msgs.push(v.message);
    if (typeof v.reason === 'string' && v.reason && v.reason !== v.message) msgs.push(v.reason);
    const data = v.data as { errors?: unknown } | undefined;
    if (data && Array.isArray(data.errors)) {
      for (const e of data.errors) {
        const m = (e as { message?: unknown } | undefined)?.message;
        const t = typeof m === 'string' ? m : (m as { translation?: unknown } | undefined)?.translation;
        if (typeof t === 'string' && t) msgs.push(t);
      }
    }
    return msgs.length > 0 ? { errorMessages: msgs } : {};
  } catch {
    return {};
  }
}

export class ConfluenceNotConfigured extends JiraNotConfigured {
  readonly code: ConfluenceErrorCode = 'AUTH_FAILED';
  constructor(what: 'url' | 'token') {
    super(what);
    this.message =
      what === 'url'
        ? 'Confluence is not set up: no address. Set jobs.confluence.url (for example https://confluence.example.test, with any context path such as /confluence), or the JOBS_CONFLUENCE_URL environment variable.'
        : 'Confluence is not set up: no personal access token. Run "J.O.B.S: Set Confluence token", or put the token in JOBS_CONFLUENCE_PAT (Cloud: JOBS_CONFLUENCE_EMAIL and JOBS_CONFLUENCE_TOKEN).';
    this.name = 'ConfluenceNotConfigured';
  }
}

export class ConfluenceAuthError extends JiraAuthError {
  readonly code: ConfluenceErrorCode = 'AUTH_FAILED';
  constructor(host: string) {
    super(host);
    this.message = `HTTP 401: ${host} refused the Confluence token. It may have expired or been revoked, or personal access tokens may be turned off. Create a new one in Confluence (profile, Personal Access Tokens; Cloud: an API token with your email) and store it again.`;
    this.name = 'ConfluenceAuthError';
  }
}

export class ConfluenceCaptchaError extends JiraCaptchaError {
  readonly code: ConfluenceErrorCode = 'AUTH_FAILED';
  constructor(host: string) {
    super(host);
    this.message = `${host} wants a CAPTCHA answered before it accepts the token again. Sign in to Confluence once in a browser, then try again.`;
    this.name = 'ConfluenceCaptchaError';
  }
}

export class ConfluenceForbiddenError extends JiraForbiddenError {
  readonly code: ConfluenceErrorCode = 'AUTH_FAILED';
  constructor(host: string, detail: string) {
    super(host, detail);
    this.message = `HTTP 403: ${host} does not allow this${detail ? ` (${detail})` : ''}. The token's user may lack permission for this space or page.`;
    this.name = 'ConfluenceForbiddenError';
  }
}

/** HTTP 404: no such page, space or address. */
export class ConfluenceNotFoundError extends JiraApiError {
  readonly code: ConfluenceErrorCode = 'NOT_FOUND';
  constructor(body: JiraErrorBody, what: string) {
    super(404, body, what);
    this.name = 'ConfluenceNotFoundError';
  }
}

/** HTTP 400 / 409 / 422: Confluence refused the content (a title already used, a stale version, a bad request). */
export class ConfluenceValidationError extends JiraApiError {
  readonly code: ConfluenceErrorCode = 'VALIDATION';
  constructor(status: number, body: JiraErrorBody, what: string, hint = '') {
    super(status, body, what);
    if (hint) this.message = `${this.message} - ${hint}`;
    this.name = 'ConfluenceValidationError';
  }
}

/** Any other non-2xx answer. */
export class ConfluenceApiError extends JiraApiError {
  readonly code: ConfluenceErrorCode = 'API_ERROR';
  constructor(status: number, body: JiraErrorBody, what: string) {
    super(status, body, what);
    this.name = 'ConfluenceApiError';
  }
}

export class ConfluenceHtmlError extends JiraHtmlError {
  readonly code: ConfluenceErrorCode = 'API_ERROR';
  constructor(host: string, status: number) {
    super(host, status);
    this.message = `${host} answered with a web page instead of JSON (HTTP ${status}). Either a proxy, a VPN portal or a single-sign-on page is in the way (sign in there in a browser, or set http.proxy), or the Confluence address is wrong: check the context path (for example https://${host}/confluence) in jobs.confluence.url.`;
    this.name = 'ConfluenceHtmlError';
  }
}

/** Where a redirect points, as host and path only (no query, no fragment: a sign-in redirect may carry a token or a session id there). */
export function redirectTarget(location: string | undefined, from: string): string {
  if (!location?.trim()) return '';
  try {
    const u = new URL(location.trim(), from);
    return `${u.host}${u.pathname}`;
  } catch {
    return '';
  }
}

/**
 * HTTP 3xx. The client never follows a redirect (the token would go with it), and an API address that redirects is not the API: on Data
 * Center it is almost always the site root without the context path (`https://site.example.test` answers 301 to a portal page, `https://site.example.test/confluence`
 * is the API). A ConfluenceHtmlError, so the wizard treats it as a wrong address and tries the context path.
 */
export class ConfluenceRedirectError extends ConfluenceHtmlError {
  readonly location: string;
  constructor(host: string, status: number, location: string, suggestion: string) {
    super(host, status);
    this.location = location;
    this.message = `${host} answered HTTP ${status}, a redirect${location ? ` to ${location}` : ''}, instead of Confluence data: the Confluence address redirects, so it is not the Confluence API. The address probably lacks its context path: set jobs.confluence.url to ${suggestion || `the address with its context path (for example https://${host}/confluence)`}.`;
    this.name = 'ConfluenceRedirectError';
  }
}

export class ConfluenceNotJsonError extends JiraNotJsonError {
  readonly code: ConfluenceErrorCode = 'API_ERROR';
  constructor(host: string, status: number, sample: string) {
    super(host, status, sample);
    this.name = 'ConfluenceNotJsonError';
  }
}

/** A write was asked for while writes are not enabled (the read-only default). Nothing was sent. */
export class ConfluenceWriteRefused extends Error {
  readonly code: ConfluenceErrorCode = 'VALIDATION';
  constructor() {
    super('refused: Confluence is read-only by default. Writes need --allow-write (CLI) or jobs.confluence.allowWrite (editor). Nothing was sent.');
    this.name = 'ConfluenceWriteRefused';
  }
}

/** The address is not HTTPS (and not localhost). The token would travel in clear text, so no call is made. */
export class ConfluenceInsecureUrlError extends Error {
  readonly code: ConfluenceErrorCode = 'VALIDATION';
  constructor(host: string) {
    super(`refused: the Confluence address http://${host} is not HTTPS. A token must not travel in clear text; use https:// (plain http is accepted only for localhost).`);
    this.name = 'ConfluenceInsecureUrlError';
  }
}

/** confluence-cli's error code for any error thrown by the client. Unknown errors are API_ERROR. */
export function confluenceErrorCode(err: unknown): ConfluenceErrorCode {
  const c = (err as { code?: unknown } | undefined)?.code;
  if (c === 'AUTH_FAILED' || c === 'NOT_FOUND' || c === 'VALIDATION' || c === 'API_ERROR' || c === 'NETWORK') return c;
  if (err instanceof HttpNetworkError) return 'NETWORK';
  if (err instanceof JiraAuthError || err instanceof JiraForbiddenError || err instanceof JiraCaptchaError || err instanceof JiraNotConfigured) return 'AUTH_FAILED';
  return 'API_ERROR';
}
