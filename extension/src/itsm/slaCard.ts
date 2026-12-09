// The SLA card of the focus, which stands where the acceptance criteria stand (an incident has none). Pure: the task_sla clocks of the
// record and the time come in; the card's numbers and words come out (Board A of the design: "Resolution", "82% · 38 min left · due 15:08", the response
// clock muted as "Response met at 11:52", a thin track in the SLA tone with ticks at 50% and 75%, and the rule line).
// The tone is the queue's (itsm/model.ts `bindingSla`): grey under 50%, yellow from 50%, red from 75% or breached; a paused clock is grey.

import { bindingSla, SLA_RED_FROM, SLA_YELLOW_FROM, type SlaTone } from './model.js';
import type { ItsmSla } from './types.js';

export interface SlaCard {
  tone: SlaTone;
  /** "Resolution". */
  name: string;
  /** "82% · 38 min left · due 15:08". */
  line: string;
  /** The filled part of the track, 0 to 100. */
  width: number;
  /** Where the ticks sit. */
  ticks: readonly [number, number];
  /** "Response met at 11:52", muted. Absent when the ticket has no response clock. */
  response?: string;
  paused: boolean;
  breached: boolean;
  rule: string;
}

export const SLA_RULE = 'Yellow from 50%, red from 75% or breached. On hold pauses it.';

const pad = (n: number): string => String(n).padStart(2, '0');
/** "15:08" for today, "17 Nov 09:30" on another day (the host time zone, which is the person's clock). */
export function clockLabel(at: number, now: number): string {
  const d = new Date(at);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString() ? hm : `${d.getDate()} ${d.toLocaleString('en', { month: 'short' })} ${hm}`;
}

/** "Resolution 4h" is the instance name for the definition; the card says "Resolution". */
const shortName = (n: string): string => n.replace(/\s+\d+\s*(?:m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)\b.*$/i, '').trim() || n;

const isResponse = (s: ItsmSla): boolean => /response/i.test(s.name);

function responseLine(slas: readonly ItsmSla[], binding: string | undefined, now: number): string | undefined {
  const r = slas.find((s) => isResponse(s) && s.name !== binding);
  if (!r) return undefined;
  const stage = r.stage;
  if (r.breached || stage === 'breached') return 'Response breached';
  if (stage === 'achieved' || stage === 'completed' || stage === 'complete') return r.endedAt !== undefined ? `Response met at ${clockLabel(r.endedAt, now)}` : 'Response met';
  if (stage === 'cancelled' || stage === 'canceled' || stage === 'not_applicable') return undefined;
  return r.plannedEnd !== undefined ? `Response due ${clockLabel(r.plannedEnd, now)}` : 'Response running';
}

/** The card of a record clocks, or undefined when it has none to show (the card is then not drawn). */
export function slaCard(slas: readonly ItsmSla[], now: number): SlaCard | undefined {
  // The binding clock is the most urgent LIVE one, response clocks included (a response clock still running is what the person must beat first).
  const view = bindingSla(slas, now);
  if (!view) {
    const resp = responseLine(slas, undefined, now);
    return resp ? { tone: 'grey', name: 'SLA', line: 'No clock running', width: 0, ticks: [SLA_YELLOW_FROM, SLA_RED_FROM], response: resp, paused: false, breached: false, rule: SLA_RULE } : undefined;
  }
  const pct = `${Math.round(view.percentage)}%`;
  const due = view.plannedEnd !== undefined ? clockLabel(view.plannedEnd, now) : undefined;
  const line = view.paused ? [pct, 'SLA paused'] : view.breached ? [pct, view.label, due ? `was due ${due}` : ''] : [pct, view.label, due ? `due ${due}` : ''];
  const response = responseLine(slas, view.name, now);
  return {
    tone: view.tone,
    name: shortName(view.name),
    line: line.filter(Boolean).join(' · '),
    width: Math.max(0, Math.min(100, view.percentage)),
    ticks: [SLA_YELLOW_FROM, SLA_RED_FROM],
    ...(response ? { response } : {}),
    paused: view.paused,
    breached: view.breached,
    rule: SLA_RULE,
  };
}
