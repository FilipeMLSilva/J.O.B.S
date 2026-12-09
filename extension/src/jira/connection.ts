// The test call chain for the setup wizard and `jobs.jira.whoami`: address and server, token and user, project, fields. It stops at the
// first failure and says it in one sentence (a web page where Jira data should be is named: a proxy, a sign-in page or a wrong context
// path). Pure; the client is injected.

import { JiraHtmlError } from './errors.js';
import type { JiraReadPort } from './types.js';

export interface ConnectionStep {
  id: 'server' | 'myself' | 'project' | 'fields';
  label: string;
  ok: boolean;
  detail: string;
}

export interface ConnectionReport {
  ok: boolean;
  steps: ConnectionStep[];
  /** Set when the wizard should store the user's login name (assignment takes it). */
  user?: string;
  /** Acceptance Criteria custom field ids found, for stage A. */
  acceptanceFields?: { id: string; name: string }[];
  /** True when the failure is "a web page came back" (wrong address or a proxy). */
  html?: boolean;
}

const ACCEPTANCE_RE = /acceptance\s+criteri|^acs?$|definition of done/i;

/** One sentence for any Jira error: the client's own errors already say what to do. */
export function explainJiraError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function testJiraConnection(jira: JiraReadPort, projectKey = ''): Promise<ConnectionReport> {
  const steps: ConnectionStep[] = [];
  const fail = (id: ConnectionStep['id'], label: string, err: unknown): ConnectionReport => {
    steps.push({ id, label, ok: false, detail: explainJiraError(err) });
    return { ok: false, steps, ...(err instanceof JiraHtmlError ? { html: true } : {}) };
  };
  try {
    const info = await jira.serverInfo();
    steps.push({ id: 'server', label: 'Address', ok: true, detail: `${jira.baseUrl()} (${info.deploymentType || 'Jira'} ${info.version})`.trim() });
  } catch (err) {
    // /serverInfo answers without a token on most servers; a 401 here is still the token, so it falls through to a clear message.
    return fail('server', 'Address', err);
  }
  let user: string;
  try {
    const me = await jira.myself();
    user = me.name;
    steps.push({ id: 'myself', label: 'Token', ok: true, detail: `signed in as ${me.displayName || me.name} (${me.name})` });
  } catch (err) {
    return fail('myself', 'Token', err);
  }
  try {
    const projects = await jira.projects();
    if (projectKey && !projects.some((p) => p.key === projectKey)) {
      steps.push({ id: 'project', label: 'Project', ok: false, detail: `project ${projectKey} is not among the ${projects.length} project(s) this token can see` });
      return { ok: false, steps, user };
    }
    steps.push({ id: 'project', label: 'Project', ok: true, detail: projectKey ? `${projectKey} is visible` : `${projects.length} project(s) visible` });
  } catch (err) {
    return { ...fail('project', 'Project', err), user };
  }
  let acceptanceFields: { id: string; name: string }[] = [];
  try {
    acceptanceFields = (await jira.fields()).filter((f) => f.custom && ACCEPTANCE_RE.test(f.name.trim())).map((f) => ({ id: f.id, name: f.name }));
    steps.push({ id: 'fields', label: 'Fields', ok: true, detail: acceptanceFields.length > 0 ? `acceptance criteria field: ${acceptanceFields.map((f) => `${f.name} (${f.id})`).join(', ')}` : 'no acceptance criteria field found (they are read from the description)' });
  } catch (err) {
    // The field list can be restricted; this is not a connection failure.
    steps.push({ id: 'fields', label: 'Fields', ok: true, detail: `the field list could not be read (${explainJiraError(err).slice(0, 80)}); acceptance criteria are read from the description` });
  }
  return { ok: true, steps, user, acceptanceFields };
}
