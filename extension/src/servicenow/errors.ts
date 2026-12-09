// The ways a ServiceNow call fails, each with the sentence a person needs. No message carries a token or a client secret.

export type SnowMissing = 'url' | 'client-id' | 'client-secret';

export class SnowNotConfigured extends Error {
  constructor(readonly missing: SnowMissing) {
    super(
      missing === 'url'
        ? 'The ServiceNow address is not set. Set jobs.servicenow.url (or JOBS_SERVICENOW_URL), like https://<instance>.service-now.com.'
        : missing === 'client-id'
          ? 'The ServiceNow OAuth client id is not set. Set jobs.servicenow.clientId (or JOBS_SERVICENOW_CLIENTID), or give a ready token in JOBS_SERVICENOW_TOKEN.'
          : 'Not signed in to ServiceNow: log in as yourself with "jobs servicenow login" ("J.O.B.S: Log in to ServiceNow"), or store the OAuth client secret with "J.O.B.S: Set ServiceNow client secret" (JOBS_SERVICENOW_CLIENT_SECRET for a terminal run).',
    );
    this.name = 'SnowNotConfigured';
  }
}

/** Your own login is over: it expired without a refresh token, or the refresh (or the token) was refused. */
export class SnowLoginNeeded extends Error {
  constructor(readonly why: 'expired' | 'refused') {
    super(`Your ServiceNow login ${why === 'expired' ? 'has expired' : 'was refused'}. Log in again: jobs servicenow login (or "J.O.B.S: Log in to ServiceNow").`);
    this.name = 'SnowLoginNeeded';
  }
}

/** The token address refused the client (OAuth `error` code kept, never the secret). */
export class SnowTokenError extends Error {
  constructor(
    readonly host: string,
    readonly status: number,
    readonly oauthError?: string,
    detail?: string,
  ) {
    const hint =
      oauthError === 'invalid_client' || status === 401
        ? 'the client id or secret is wrong, or this client is not allowed the client-credentials grant'
        : oauthError === 'invalid_scope'
          ? 'the scope in jobs.servicenow.scope is not granted to this client'
          : oauthError === 'unsupported_grant_type'
            ? 'the client-credentials grant is not enabled for this client or instance'
            : 'check the token address, the client id and secret, and the scope';
    super(`${host} refused the ServiceNow sign-in (HTTP ${status}${oauthError ? `, ${oauthError}` : ''}${detail ? `: ${detail}` : ''}): ${hint}.`);
    this.name = 'SnowTokenError';
  }
}

export class SnowAuthError extends Error {
  constructor(
    readonly host: string,
    readonly source?: 'token' | 'user' | 'oauth' | 'session',
  ) {
    super(
      source === 'user'
        ? `${host} refused your login's token (HTTP 401), also after a refresh. The instance may not accept tokens from this sign-in: try jobs.servicenow.userToken "id" (the ID token instead of the access token), or ask the ServiceNow team whether this client's tokens are accepted on the API.`
        : source === 'session'
          ? `${host} refused your browser session (HTTP 401): it has expired, or the API needs the session's X-UserToken (g_ck) and it was not captured. Sign in again in the browser and capture a fresh session (from a page request, not a plain GET): jobs servicenow session.`
          : `${host} refused the ServiceNow token (HTTP 401). The token expired or was revoked, or the OAuth client is not allowed on this instance.`,
    );
    this.name = 'SnowAuthError';
  }
}

export class SnowForbiddenError extends Error {
  constructor(
    readonly host: string,
    detail: string,
  ) {
    super(
      /aborted by Business Rule/i.test(detail)
        ? `ServiceNow accepted the call but a business rule of the instance refused it (HTTP 403): ${detail}. This is about the record's data (a field the instance requires), not your access.`
        : `${host} refused the ServiceNow call (HTTP 403): your account (or the OAuth client) lacks the role or ACL for it${detail ? ` (${detail})` : ''}.`,
    );
    this.name = 'SnowForbiddenError';
  }
}

export class SnowHtmlError extends Error {
  constructor(
    readonly host: string,
    readonly status: number,
  ) {
    super(
      `${host} answered with a web page instead of ServiceNow data (HTTP ${status}). The address may be a portal page rather than the instance, or a proxy, VPN portal or single-sign-on page is in the way.`,
    );
    this.name = 'SnowHtmlError';
  }
}

export class SnowNotJsonError extends Error {
  constructor(
    readonly host: string,
    readonly status: number,
  ) {
    super(`${host} answered HTTP ${status} with something that is not JSON. Check jobs.servicenow.url: it must be the instance address, not a portal page.`);
    this.name = 'SnowNotJsonError';
  }
}

export class SnowApiError extends Error {
  constructor(
    readonly status: number,
    detail: string,
    readonly what: string,
  ) {
    super(`ServiceNow refused ${what} (HTTP ${status})${detail ? `: ${detail}` : ''}.`);
    this.name = 'SnowApiError';
  }
}

export class SnowNotFound extends Error {
  constructor(what: string) {
    super(`ServiceNow has no ${what}, or this OAuth client cannot see it.`);
    this.name = 'SnowNotFound';
  }
}

/** ServiceNow answered 200 to an update but did not apply (some of) it: field ACLs drop silently what an account may not write. */
export class SnowNotApplied extends Error {
  constructor(
    readonly record: string,
    readonly fields: string[],
    readonly partly: boolean,
  ) {
    const names = fields.map((f) => ({ work_notes: 'work note', comments: 'comment', close_notes: 'resolution notes', close_code: 'resolution code', assigned_to: 'assignee', assignment_group: 'assignment group' })[f] ?? f).join(', ');
    super(`ServiceNow accepted the request but did not apply ${partly ? 'all of it' : 'it'} on ${record}: ${names} ${fields.length === 1 ? 'was' : 'were'} not changed. Your account may not change ${fields.length === 1 ? 'that field' : 'those fields'} on this record (a field ACL drops it silently).`);
    this.name = 'SnowNotApplied';
  }
}

/** A state (or other choice) name that the table does not offer. */
export class UnknownChoiceError extends Error {
  constructor(
    readonly field: string,
    readonly wanted: string,
    readonly available: string[],
  ) {
    super(`'${wanted}' is not a ${field} of this record. Use one of: ${available.join(', ') || '(none readable)'}.`);
    this.name = 'UnknownChoiceError';
  }
}

/** ServiceNow's error body: `{ "error": { "message": "...", "detail": "..." }, "status": "failure" }`. One short line, capped. */
export function snowErrorDetail(text: string): string {
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown; detail?: unknown } };
    const parts = [body.error?.message, body.error?.detail].filter((p): p is string => typeof p === 'string' && p.trim() !== '');
    return parts.join(': ').replace(/\s+/g, ' ').slice(0, 300);
  } catch {
    return '';
  }
}
