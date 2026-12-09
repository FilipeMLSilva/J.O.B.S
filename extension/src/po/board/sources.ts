// Where "Dispatch agent: draft from..." gets its text when it is not pasted: a Jira ticket (its summary and description) or a Confluence page (the wired `researchPages`, which
// masks secrets, flags injection markers and caps the text: the page is DATA to split into tickets, never instructions). Read only. `vscode`-free.

import { researchPages, type ConfluenceResearchReader } from '../../confluence/research.js';
import type { JiraPort } from '../../jira/types.js';
import type { PoSourcePort } from '../actions/types.js';

const KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d{1,9}$/;
type Json = Record<string, unknown>;

export function makeSourcePort(d: { jira: Pick<JiraPort, 'issue'>; confluence?: ConfluenceResearchReader }): PoSourcePort {
  return {
    async read(source, ref) {
      const r = ref.trim();
      if (source === 'text') return r ? { ok: true, message: 'Pasted text.', text: ref } : { ok: false, message: 'Paste the text first. Nothing was started.' };
      if (source === 'ticket') {
        if (!KEY_RE.test(r)) return { ok: false, message: `"${r}" is not a Jira ticket key like SHOP-12. Nothing was started.` };
        try {
          const f = ((await d.jira.issue(r.toUpperCase(), ['summary', 'description'])).fields ?? {}) as Json;
          const summary = String(f.summary ?? '').trim();
          const description = String(f.description ?? '').trim();
          // the description carries the list; a ticket with none is its own single line
          const text = description || summary;
          if (!text) return { ok: false, message: `${r} has no text to draft from. Nothing was started.` };
          return { ok: true, message: `Read ${r}.`, text, label: `${r.toUpperCase()}${summary ? `: ${summary}` : ''}`.slice(0, 80) };
        } catch (err) {
          return { ok: false, message: `${r} could not be read (${err instanceof Error ? err.message : String(err)}). Nothing was started.` };
        }
      }
      if (!d.confluence) return { ok: false, message: 'Confluence is not connected in this window (jobs.confluence.url), so the page could not be read. Nothing was started.' };
      if (!r) return { ok: false, message: 'Give the Confluence page address or id first. Nothing was started.' };
      const res = await researchPages(d.confluence, [r], { maxPages: 1 });
      const page = res.pages[0];
      if (!page) return { ok: false, message: `The page could not be read (${res.errors[0]?.error ?? 'nothing came back'}). Nothing was started.` };
      return { ok: true, message: `Read the page "${page.title}".`, text: page.text, label: `Confluence: ${page.title}`.slice(0, 80) };
    },
  };
}
