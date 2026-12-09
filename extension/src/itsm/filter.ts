// The ITSM filter. The default is NO filter: everything the base scope returns (read.ts `mineQuery`). The optional
// `jobs.itsm.filter` is a ServiceNow ENCODED QUERY (what ServiceNow's own list filter builds, copied with "Copy query"), or one of the
// person's saved ServiceNow filters (`sys_filter`). It is ANDed with the base scope and can only NARROW it, never widen:
//
//   base ^ filter     the clauses of an encoded query are ANDed by `^`; `^OR` joins a term to the clause BEFORE it. So a filter's own
//                     `^OR` stays inside the filter's clauses, and the base's clauses are still all ANDed: the base holds.
//   what could widen:  a leading `OR` (it would join the BASE's last clause: "...^ORopened_by=me^ORpriority=1" shows every priority 1),
//                     and `^NQ` (a second, independent query: a UNION, so its half is not under the base at all). Both are refused with a reason.
//
// (`testFilter`, in filterTest.ts, reads with the base AND the filter and reports the count; an invalid query shows ServiceNow's own error text.)


export type FilterCheck = { ok: true; query: string } | { ok: false; error: string };

/** The filter as clauses, or why it may not be used. Pure. An empty filter is fine (no filter). */
export function checkFilter(raw: string | undefined): FilterCheck {
  const text = (raw ?? '').trim();
  if (text === '') return { ok: true, query: '' };
  if (/[\r\n]/.test(text)) return { ok: false, error: 'An encoded query is one line: it has no line breaks. Copy it again with "Copy query".' };
  const parts = text.replace(/^\^+/, '').replace(/\^+$/, '').replace(/\^EQ$/, '').split('^');
  if (parts.some((p) => p.startsWith('NQ'))) return { ok: false, error: 'This query joins another with ^NQ, which would show records outside the base scope (yours, your groups, your watch list, opened by you). Use one query; ^OR inside it is fine.' };
  const first = parts[0] ?? '';
  if (/^OR(?!DERBY)/.test(first)) return { ok: false, error: 'This query starts with OR, which would join it to the base scope and show more than it. Start with a condition, like priority<=2.' };
  const clauses = parts.filter((p) => p !== '');
  return clauses.length === 0 ? { ok: true, query: '' } : { ok: true, query: clauses.join('^') };
}

/** The base scope ANDed with the filter (the filter only narrows). Throws when the filter may not be used; an empty filter returns the base. */
export function andFilter(base: string, filter: string | undefined): string {
  const c = checkFilter(filter);
  if (!c.ok) throw new Error(c.error);
  return c.query === '' ? base : `${base}^${c.query}`;
}
