// The test call chain for the setup wizard and `jobs confluence test`: address, token and user, spaces. Stops at the first failure and says it
// in one sentence (a web page where Confluence data should be is named: a proxy, a sign-in page or a wrong context path). Mirrors
// jira/connection.ts (same `ConnectionReport` shape, same `html` flag). Pure; the client is injected.

import { ConfluenceHtmlError } from './errors.js';
import { JiraHtmlError } from '../jira/errors.js';
import type { ConnectionReport, ConnectionStep } from '../jira/connection.js';
import type { ConfluenceReadPort } from './types.js';

export type { ConnectionReport, ConnectionStep };

export const explainConfluenceError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function testConfluenceConnection(c: ConfluenceReadPort, spaceKeys: readonly string[] = []): Promise<ConnectionReport> {
  const steps: ConnectionStep[] = [];
  const fail = (id: ConnectionStep['id'], label: string, err: unknown, user?: string): ConnectionReport => {
    steps.push({ id, label, ok: false, detail: explainConfluenceError(err) });
    return { ok: false, steps, ...(user ? { user } : {}), ...(err instanceof ConfluenceHtmlError || err instanceof JiraHtmlError ? { html: true } : {}) };
  };
  try {
    await c.ping();
    steps.push({ id: 'server', label: 'Address', ok: true, detail: `${c.baseUrl()} (Confluence ${c.flavor() === 'cloud' ? 'Cloud' : 'Data Center / Server'})` });
  } catch (err) {
    return fail('server', 'Address', err);
  }
  let user: string;
  try {
    const me = await c.currentUser();
    user = me.name;
    steps.push({ id: 'myself', label: 'Token', ok: true, detail: `signed in as ${me.displayName || me.name} (${me.name})` });
  } catch (err) {
    return fail('myself', 'Token', err);
  }
  try {
    const spaces = await c.spaces(200);
    const missing = spaceKeys.filter((k) => !spaces.some((s) => s.key.toLowerCase() === k.toLowerCase()));
    if (missing.length > 0) {
      steps.push({ id: 'project', label: 'Spaces', ok: false, detail: `space ${missing.join(', ')} is not among the ${spaces.length} space(s) this token can see` });
      return { ok: false, steps, user };
    }
    steps.push({ id: 'project', label: 'Spaces', ok: true, detail: spaceKeys.length > 0 ? `${spaceKeys.join(', ')} visible` : `${spaces.length} space(s) visible` });
  } catch (err) {
    return fail('project', 'Spaces', err, user);
  }
  return { ok: true, steps, user };
}
