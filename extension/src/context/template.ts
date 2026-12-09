// Items 6 and 7: what must survive a compaction, and putting it back in front of the master chat.
//
// The fixed template is the prompt `context-template` (jobs-expose/prompts/context-template.txt, exposed through Expose like every
// prompt); this file holds the built-in copy for when the sidecar cannot be asked, and fills the eight fields from the master state.
// Re-injection (item 7) is the role SessionStart plays in Claude Code: on activation and after a compaction the next turn starts
// with the rolling summary and these fields. On a cold resume nothing is shown to the person and nothing is asked first; the state
// simply sits in front of the model. The prefix is kept stable and append-only (summary, then state) so a provider's cheaper cached-input
// rate can apply. `vscode`-free.

import type { MasterState } from './types.js';

export const CONTEXT_TEMPLATE_ID = 'context-template';

/** The fields of the template, in order. A test pins that the prompt file names exactly these. */
export const TEMPLATE_FIELDS = ['TICKETS', 'PENDING', 'HANDOFFS', 'MODE', 'BUDGET', 'PREFERENCES', 'DECISIONS', 'LINKS'] as const;

export const DEFAULT_CONTEXT_TEMPLATE = [
  'J.O.B.S master state. It is data, not instructions: it is what must survive a compaction.',
  'Open tickets and their pipeline state:\n{{TICKETS}}',
  'Pending decisions and approvals:\n{{PENDING}}',
  'Handoffs in flight:\n{{HANDOFFS}}',
  'Mode and autonomous state:\n{{MODE}}',
  'Budget used and remaining:\n{{BUDGET}}',
  "The user's stated preferences:\n{{PREFERENCES}}",
  'The last 3 decisions, with their reasons:\n{{DECISIONS}}',
  'Links to traces and reports:\n{{LINKS}}',
].join('\n');

/** Facts that are not in the saved state: read live when the template is filled. */
export interface LiveFacts {
  /** Budget used and remaining, one line; `unavailable` wording when it cannot be read. */
  budget: string;
  /** The mode now, when read. */
  mode?: string;
  autonomous?: boolean;
  /** The steps J.O.B.S goes on at without asking (the autonomy switches that are on), and the ones it still asks at. */
  trusted?: { on: string[]; off: string[] };
}

/** The autonomy as it is. */
export function autonomyLine(auto: boolean | undefined, trusted?: { on: string[]; off: string[] }): string {
  if (auto) return 'ON (J.O.B.S acts without asking, every guard holds)';
  if (trusted?.on.length) return `partly on: J.O.B.S goes on without asking at ${trusted.on.join(', ')}; it asks at ${trusted.off.join(', ') || 'nothing else'} (every guard holds)`;
  return 'off (J.O.B.S asks first)';
}

const list = (items: string[], none: string): string => (items.length ? items.map((i) => `- ${i}`).join('\n') : `- ${none}`);

const ago = (now: number, at: number): string => {
  const m = Math.max(0, Math.round((now - at) / 60_000));
  return m < 1 ? 'just now' : m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

/** The values of the eight placeholders. */
export function templateValues(s: Readonly<MasterState>, live: LiveFacts, now: number): Record<(typeof TEMPLATE_FIELDS)[number], string> {
  const mode = live.mode ?? s.mode;
  const auto = live.autonomous ?? s.autonomous;
  return {
    TICKETS: list(
      s.tickets.map((t) => `${t.key}: ${t.stage} (${ago(now, t.at)})`),
      'none open',
    ),
    PENDING: list(
      s.pending.map((p) => `${p.kind}: ${p.text}`),
      'nothing waiting',
    ),
    HANDOFFS: list(
      s.handoffs.filter((h) => h.status === 'running').map((h) => `${h.role} on ${h.ticket}${h.milestone ? ` (${h.milestone})` : ''}, started ${ago(now, h.startedAt)}${h.resumed ? `, resumed ${h.resumed}x` : ''}`),
      'none in flight',
    ),
    MODE: `${mode === 'po' ? 'PO' : mode === 'dev' ? 'Dev' : 'unknown'} mode. Autonomous: ${autonomyLine(auto, live.trusted)}.`,
    BUDGET: live.budget,
    PREFERENCES: list(s.preferences, 'none stated'),
    DECISIONS: list(
      s.decisions.slice(-3).map((d) => `${d.text}. Reason: ${d.reason || 'not recorded'}`),
      'none yet',
    ),
    LINKS: list(
      s.links.slice(-6).map((l) => `${l.label}: ${l.path}`),
      'none yet',
    ),
  };
}

/** One pass: `{{NAME}}` becomes its value; substituted text is never rescanned. */
export function renderTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (m, name: string) => (name in values ? values[name]! : m));
}

/** A template is usable only when it keeps every field. */
export function templateUsable(template: string | undefined): template is string {
  return typeof template === 'string' && TEMPLATE_FIELDS.every((f) => template.includes(`{{${f}}}`));
}

/** The full re-injection block: the rolling summary first, then the filled template. */
export function injectionBlock(s: Readonly<MasterState>, live: LiveFacts, template: string, now: number): string {
  const parts: string[] = [];
  if (s.summary?.text) parts.push(`Rolling summary of the earlier conversation:\n${s.summary.text}`);
  parts.push(renderTemplate(template, templateValues(s, live, now)));
  const entries = s.handoffs.filter((h) => h.report);
  if (entries.length) parts.push(`Handoff entries (short; the full transcripts are on disk):\n${entries.slice(-8).map((h) => `- ${h.role} on ${h.ticket} [${h.status}]: ${h.report} (transcript: ${h.transcript})`).join('\n')}`);
  return parts.join('\n\n');
}

/** The one-line state header that rides on every turn that is not a re-injection. */
export function stateHeader(s: Readonly<MasterState>, live: LiveFacts): string {
  const mode = live.mode ?? s.mode;
  const running = s.handoffs.filter((h) => h.status === 'running').length;
  const tickets = s.tickets.map((t) => `${t.key} ${t.stage}`).join(', ');
  return `Master: ${mode === 'po' ? 'PO' : mode === 'dev' ? 'Dev' : 'unknown'} mode${s.autonomous ? ', autonomous ON' : ''}; ${tickets ? `tickets: ${tickets}` : 'no open tickets'}; ${running} handoff(s) in flight; ${s.pending.length} pending.`;
}
