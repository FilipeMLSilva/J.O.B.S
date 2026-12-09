// A review post counts as the person's yes only when it is BOUND to a J.O.B.S question the person answered themselves
// (on the cockpit card or a popup, never relayed by a chat) and whose text shows THAT review body and verdict. A `personApproved` string the model wrote
// is no yes: it is not bound to the text or the verdict, and the model could write it for anything. `vscode`-free.

import { createHash } from 'node:crypto';
import type { GateAnswer, PendingGate } from '../devagent/pipeline/gates.js';

/** The person's answer, as words: a yes to post (an option such as "Approve with my proposed text", "post it", "yes"), not a no or a wait. */
export function personSaidYes(said: unknown): boolean {
  const t = typeof said === 'string' ? said.trim().toLowerCase() : '';
  if (t.length < 2) return false;
  if (/\b(no|not|don'?t|do not|cancel|stop|wait|hold|later|discard|skip|never)\b/.test(t)) return false;
  return /\b(yes|yep|ok|okay|sure|go|go ahead|post|send|publish|approve|approved|request changes|ship|do it|confirm|fine|agreed?|lgtm)\b/.test(t);
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** The hash a post is recorded under (its text, whitespace-normalised). */
export const bodyHash = (body: string): string => createHash('sha256').update(norm(body)).digest('hex').slice(0, 16);

const FRESH_MS = 30 * 60_000;

/** The surfaces that are the person's own (a chat answer is the model's relay, so it is not one of them). */
const OWN_SURFACE = /^(the cockpit|the popup)\b/;

interface Yes {
  text: string;
  at: number;
}

export class PersonYes {
  private readonly yes: Yes[] = [];

  /** Notes an answered question: kept only when the person gave it themselves and picked a yes. */
  noteAnswer(g: PendingGate, a: GateAnswer, via: string | undefined, now: number): void {
    if (g.step !== 'ask' || !g.ask || !OWN_SURFACE.test(via ?? '')) return;
    if (a.action !== 'choose') return;
    const labels = g.ask.options.filter((o) => a.options.includes(o.id)).map((o) => o.label);
    if (!labels.length || !labels.every((l) => personSaidYes(l))) return;
    this.yes.push({ text: norm(`${g.ask.context}\n${g.ask.question}\n${labels.join(' ')}`), at: now });
    while (this.yes.length > 50) this.yes.shift();
  }

  /** True when the person said yes, themselves, to a question showing this body and this verdict. */
  has(body: string, verdict: string, now: number): boolean {
    const b = norm(body);
    if (b.length < 2) return false;
    const v = verdict === 'request-changes' ? 'request changes' : verdict;
    return this.yes.some((y) => now - y.at < FRESH_MS && y.text.includes(b) && y.text.includes(v));
  }
}

let current = new PersonYes();
export const personYes = (): PersonYes => current;
/** Tests, and the window's start. */
export const resetPersonYes = (): PersonYes => (current = new PersonYes());
