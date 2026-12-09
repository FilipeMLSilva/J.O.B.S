// Finds where the Confluence site really answers (Jira has its own check, wizard/jiraStep.ts: J.O.B.S reaches it over REST itself). On
// Data Center the app often sits under a context path (`/confluence`), and an address typed without it reaches a 404. J.O.B.S has no network path of its own
// for Confluence (only `gh`, the Atlassian connector and Copilot may reach out for it), so the check goes THROUGH the connector: start it with
// the given addresses, make one cheap read call per product, and when the answer is a not-found or an HTML page, start it
// again with the context path. One connector per attempt (a cold start is about 13 s: J18), at most two attempts, and
// the caller supplies the connection so the token is asked for once. Pure: the connector is a port.
// No longer called by the wizard (confluence/wizardStep.ts detectConfluenceContext asks J.O.B.S's own client instead). Kept as library code.

import type { McpConnection } from './ports.js';
import { callTool, countAtlassianTools, initializeMcp, type AtlassianConfig } from './atlassianStep.js';

export type AtlassianProduct = 'Confluence';

const CONTEXT_PATH: Record<AtlassianProduct, string> = { Confluence: '/confluence' };

/** The cheap read call that proves the address: one page search with a limit of 1. */
const PROBE_CALL: Record<AtlassianProduct, { tool: string; args: Record<string, unknown> }> = {
  Confluence: { tool: 'confluence_search', args: { query: 'type = page order by lastmodified desc', limit: 1 } },
};

/** Starts the connector pointing at these addresses and returns it, not yet initialised. Called once per attempt. */
export type OpenConnector = (urls: { jiraUrl: string; confluenceUrl: string }) => Promise<McpConnection>;

export interface ContextOutcome {
  /** The config to write: each address is the one that answered (or as given when none did / it was not checked). */
  config: AtlassianConfig;
  /** One plain line per product: which address answered, a correction, or a problem naming every address tried. */
  notes: { ok: boolean; text: string }[];
  /** The address that answered, per product (absent when it did not answer or could not be checked). */
  answered: { confluence?: string };
  /** Every address tried, in order. */
  tried: { jira: string[]; confluence: string[] };
}

function trimSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** The shape a wrong address produces: a not-found, or the HTML page of a web server or login screen instead of JSON. */
export function looksLikeWrongAddress(message: string): boolean {
  return /\b404\b|not found|<!doctype|<html|<body|text\/html/i.test(message);
}

/** Whether to try the context path at all: not when the address already carries it (or `/wiki`, Cloud's own path). */
function worthRetrying(product: AtlassianProduct, base: string): boolean {
  const lower = base.toLowerCase();
  return !lower.endsWith(CONTEXT_PATH[product]) && !lower.endsWith('/wiki');
}

type Verdict = { kind: 'ok' } | { kind: 'wrong-address'; message: string } | { kind: 'failed'; message: string } | { kind: 'unchecked' };

async function probeProduct(connection: McpConnection, product: AtlassianProduct, ready: boolean): Promise<Verdict> {
  if (!ready) return { kind: 'unchecked' };
  const call = PROBE_CALL[product];
  try {
    const text = await callTool(connection, call.tool, call.args);
    return looksLikeWrongAddress(text.slice(0, 400)) && /^\s*</.test(text) ? { kind: 'wrong-address', message: text.trim().slice(0, 120) } : { kind: 'ok' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return looksLikeWrongAddress(message) ? { kind: 'wrong-address', message: message.trim().slice(0, 200) } : { kind: 'failed', message };
  }
}

export async function detectAtlassianContext(open: OpenConnector, given: AtlassianConfig): Promise<ContextOutcome> {
  const base = { jira: trimSlash(given.jiraUrl), confluence: trimSlash(given.confluenceUrl) };
  const current = { ...base };
  const tried = { jira: [] as string[], confluence: [] as string[] };
  const answered: ContextOutcome['answered'] = {};
  const notes: ContextOutcome['notes'] = [];
  const failures: string[] = [];
  let pending: AtlassianProduct[] = ['Confluence'];
  const key = (_p: AtlassianProduct): 'confluence' => 'confluence';

  for (let attempt = 0; attempt < 2 && pending.length > 0; attempt++) {
    const next: AtlassianProduct[] = [];
    for (const p of pending) tried[key(p)].push(current[key(p)]);
    let connection: McpConnection | undefined;
    try {
      connection = await open({ jiraUrl: current.jira, confluenceUrl: current.confluence });
      await initializeMcp(connection);
      const counts = await countAtlassianTools(connection);
      for (const product of pending) {
        const verdict = await probeProduct(connection, product, counts ? counts.confluenceReady : true);
        const k = key(product);
        if (verdict.kind === 'ok') answered[k] = current[k];
        else if (verdict.kind === 'wrong-address' && attempt === 0 && worthRetrying(product, base[k])) next.push(product);
        else if (verdict.kind === 'wrong-address' || verdict.kind === 'failed') {
          failures.push(`${product} did not answer at ${tried[k].join(' or ')}: ${verdict.message}`);
        }
        // `unchecked`: the connector lists no such tool, which the connect proofs report with the missing variable.
      }
    } catch (err) {
      // The connector itself failed (not installed, token not given, timeout): a different address cannot fix that.
      const detail = err instanceof Error ? err.message : String(err);
      for (const product of pending) failures.push(`${product} could not be checked at ${tried[key(product)].join(' or ')}: ${detail}`);
      break;
    } finally {
      try {
        connection?.close();
      } catch {
        /* already gone */
      }
    }
    for (const product of next) current[key(product)] = base[key(product)] + CONTEXT_PATH[product];
    pending = next;
  }

  for (const product of ['Confluence'] as const) {
    const k = key(product);
    const url = answered[k];
    if (url === undefined) continue;
    notes.push(url === base[k] ? { ok: true, text: `${product} answers at ${url}.` } : { ok: true, text: `${product} answers at ${url}, not at ${base[k]}. The corrected address is used.` });
  }
  for (const product of pending) {
    const k = key(product);
    if (answered[k] === undefined && !failures.some((f) => f.startsWith(`${product} `))) {
      failures.push(`${product} did not answer at ${tried[k].join(' or ')}: the connector reported a not-found page at each. Check the address, including any context path such as ${CONTEXT_PATH[product]}.`);
    }
  }
  for (const text of failures) notes.push({ ok: false, text });
  return {
    config: { ...given, confluenceUrl: answered.confluence ?? base.confluence },
    notes,
    answered,
    tried,
  };
}
