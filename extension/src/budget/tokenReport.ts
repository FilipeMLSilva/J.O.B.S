// The token report as Markdown, for the person's own screen only (never written to a ticket, a pull request or a service). The three answers come first:
// the total and each model family's share, the five dearest tickets with their dearest step, and every turn that ran on another model than asked.
// Free of `vscode`.

import { dayOf, familyOf, sumBy, sumOf, totalTokens, type Collected, type Sum, type TokenCall } from './tokenMeter.js';

export const PERIODS = [
  { id: 'today', label: 'Today', days: 1 },
  { id: 'week', label: '7 days', days: 7 },
  { id: 'month', label: 'This month', days: 0 },
] as const;
export type PeriodId = (typeof PERIODS)[number]['id'];

/** The period's first instant, in the person's local time. */
export function periodStart(id: PeriodId, now: number): number {
  const d = new Date(now);
  if (id === 'month') return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - (id === 'week' ? 6 : 0)).getTime();
}

const n = (v: number | undefined): string => (v === undefined ? 'unknown' : Math.round(v).toLocaleString('en-US'));
const cr = (v: number | undefined): string => (v === undefined ? 'unknown' : (Math.round(v * 10) / 10).toLocaleString('en-US'));
const pct = (part: number, whole: number): string => `${whole > 0 ? Math.round((1000 * part) / whole) / 10 : 0}%`;
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ');
const turnsOf = (calls: readonly TokenCall[]): number => new Set(calls.flatMap((c) => (c.turn ? [c.turn] : []))).size;

function table(head: string, groups: { key: string; sum: Sum }[]): string[] {
  return [
    `| ${head} | Calls | Input | of it cached | Output | Credits | Calls with no token count |`,
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...groups.map((g) => `| ${cell(g.key)} | ${g.sum.calls} | ${n(g.sum.tokensIn)} | ${n(g.sum.cached)} | ${n(g.sum.tokensOut)} | ${cr(g.sum.credits)} | ${g.sum.unknownTokens} |`),
  ];
}

export function tokenReport(found: Collected, label: string): string {
  const { calls } = found;
  const out = [`# Token report: ${label}`, ''];
  if (!calls.length) {
    out.push('No model call is recorded in this period.');
    if (found.unread) out.push('', `${found.unread} chat session(s) could not be read.`);
    return out.join('\n');
  }
  const all = sumOf(calls);
  const total = totalTokens(all);

  out.push('## Total tokens', '');
  out.push(total === undefined ? 'Total tokens: unknown (no call carries a count).' : `**${n(total)} tokens** (input ${n(all.tokensIn)}, output ${n(all.tokensOut)}) in ${all.calls} calls.`);
  if (all.unknownTokens) out.push(`${all.unknownTokens} call(s) lack a token count, so the real total is higher.`);
  out.push('');
  if (total !== undefined) {
    for (const g of sumBy(calls, (c) => familyOf(c.model)).sort((a, b) => (totalTokens(b.sum) ?? -1) - (totalTokens(a.sum) ?? -1))) {
      const t = totalTokens(g.sum);
      out.push(t === undefined ? `- ${g.key}: unknown (${g.sum.calls} call(s) with no count)` : `- ${g.key}: ${n(t)} tokens, ${pct(t, total)}`);
    }
    out.push('');
  }

  out.push('## The five dearest tickets', '');
  const tickets = sumBy(calls, (c) => c.ticket);
  if (!tickets.length) out.push('No call in this period names a ticket.');
  tickets.slice(0, 5).forEach((t, i) => {
    const step = sumBy(t.calls, (c) => c.step)[0]!;
    out.push(`${i + 1}. **${t.key}**: ${cr(t.sum.credits)} credits, ${n(totalTokens(t.sum))} tokens. Dearest step: ${step.key} (${cr(step.sum.credits)} credits, ${n(totalTokens(step.sum))} tokens).`);
  });
  const loose = calls.filter((c) => !c.ticket);
  if (loose.length) out.push('', `Calls that name no ticket: ${loose.length}, ${cr(sumOf(loose).credits)} credits, ${n(totalTokens(sumOf(loose)))} tokens.`);
  out.push('');

  out.push('## Turns that did not run on the model asked for', '');
  const wrong = calls.filter((c) => c.mismatch);
  const chat = calls.filter((c) => c.source === 'chat');
  const checked = turnsOf(chat.filter((c) => c.requested));
  if (!wrong.length) out.push(checked ? `None among the ${checked} turn(s) that could be checked.` : 'No turn could be checked.');
  for (const c of wrong) {
    const turn = sumOf(calls.filter((x) => x.turn === c.turn));
    out.push(`- ${dayOf(c.at)} ${new Date(c.at).toTimeString().slice(0, 5)}, ${c.ticket ?? 'no ticket'}, ${c.step}: asked for ${c.requested}, ran on ${c.mismatch} (${n(totalTokens(turn))} tokens, ${cr(turn.credits)} credits)`);
  }
  const unchecked = turnsOf(chat) - checked;
  if (unchecked > 0) out.push('', `${unchecked} chat turn(s) could not be checked: J.O.B.S has no record of the model asked for.`);
  out.push('');

  out.push('## Re-sent context', '');
  const withCache = calls.filter((c) => c.cached !== undefined && c.tokensIn !== undefined);
  const cached = sumOf(withCache);
  out.push(
    withCache.length
      ? `${n(cached.cached)} of ${n(cached.tokensIn)} input tokens (${pct(cached.cached!, cached.tokensIn!)}) came from the cache: context sent again. This covers the ${withCache.length} call(s) that report it; how much of the other input was sent before is not recorded.`
      : 'Unknown: no call in this period reports cached input.',
  );
  out.push('');

  out.push('## By ticket', '', ...table('Ticket', sumBy(calls, (c) => c.ticket ?? 'no ticket')), '');
  out.push('## By step', '', ...table('Step', sumBy(calls, (c) => c.step)), '');
  out.push('## By model', '', ...table('Model', sumBy(calls, (c) => c.model)), '');
  out.push('## Who asked', '', ...table('Trigger', sumBy(calls, (c) => c.trigger)), '');
  out.push('## By day', '', ...table('Day', sumBy(calls, (c) => dayOf(c.at)).sort((a, b) => a.key.localeCompare(b.key))), '');

  out.push('## How far to trust this', '');
  out.push("- J.O.B.S's own calls (trigger `jobs`) are its own token counts; cached input and cache writes are not known for them.");
  out.push('- Chat figures are what VS Code recorded. Cache writes are billed by Copilot but not recorded. Credits VS Code did not report are priced from the rate table.');
  const partial = turnsOf(calls.filter((c) => c.partial));
  if (partial) out.push(`- ${partial} chat turn(s) record only their last model call, so they are counted too low.`);
  const undated = turnsOf(calls.filter((c) => c.atApprox));
  if (undated) out.push(`- ${undated} chat turn(s) carry no time and are dated by their chat's last change (or the turn before them).`);
  if (found.unread) out.push(`- ${found.unread} chat session(s) could not be read and are missing.`);
  return out.join('\n');
}
