// The test call chain for `J.O.B.S: Test the ServiceNow connection` and `jobs servicenow test`: address, sign-in, one Table API read,
// and who is signed in (the session's user, or JOBS_SERVICENOW_USER). It stops at the first failure and says it in one sentence. Pure; the client is injected.

import type { SnowClient } from './client.js';
import { SnowHtmlError } from './errors.js';

export interface SnowConnectionStep {
  id: 'address' | 'sign-in' | 'read' | 'user';
  label: string;
  ok: boolean;
  detail: string;
}

export interface SnowConnectionReport {
  ok: boolean;
  steps: SnowConnectionStep[];
  /** True when the failure is "a web page came back" (a portal address, a proxy or a sign-in page). */
  html?: boolean;
}

const explain = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function testSnowConnection(snow: SnowClient, table = 'incident'): Promise<SnowConnectionReport> {
  const steps: SnowConnectionStep[] = [];
  const fail = (id: SnowConnectionStep['id'], label: string, err: unknown): SnowConnectionReport => {
    steps.push({ id, label, ok: false, detail: explain(err) });
    return { ok: false, steps, ...(err instanceof SnowHtmlError ? { html: true } : {}) };
  };
  const base = snow.baseUrl();
  if (!base) return fail('address', 'Address', new Error('jobs.servicenow.url is not set (or JOBS_SERVICENOW_URL for a terminal run).'));
  if (!/^https?:\/\//i.test(base)) return fail('address', 'Address', new Error(`"${base}" must start with https://`));
  steps.push({ id: 'address', label: 'Address', ok: true, detail: base });
  try {
    steps.push({ id: 'sign-in', label: 'Sign-in', ok: true, detail: `token from ${await snow.signIn()}` });
  } catch (err) {
    return fail('sign-in', 'Sign-in', err);
  }
  try {
    const n = await snow.ping(table);
    steps.push({ id: 'read', label: 'Read', ok: true, detail: n > 0 ? `the ${table} table answers` : `the ${table} table answers, but shows this client no record (check its roles)` });
  } catch (err) {
    return fail('read', 'Read', err);
  }
  const userName = snow.configuredUser();
  try {
    const u = await snow.me();
    if (!u) {
      if (userName) return fail('user', 'User', new Error(`no ServiceNow user has the user name '${userName}' (check JOBS_SERVICENOW_USER)`));
      steps.push({ id: 'user', label: 'User', ok: true, detail: 'who is signed in could not be told: `mine` and `assign` without --user need it' });
      return { ok: true, steps };
    }
    steps.push({ id: 'user', label: 'User', ok: true, detail: `${u.name || u.userName} (${u.userName})` });
  } catch (err) {
    return fail('user', 'User', err);
  }
  return { ok: true, steps };
}
