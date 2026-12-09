// What a change by someone did to a field, as the person reads a diff: the lines taken out, the lines put in, and a little of what stayed around them.
// A plain longest-common-subsequence over lines (a ticket's text is short); one-line values (a status, a summary) are Previous / Current. Pure.

export type DiffLine = { op: 'same' | 'del' | 'add'; text: string } | { op: 'gap'; count: number };

const MAX_LINES = 400;
const CONTEXT = 2;

export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.replace(/\r\n?/g, '\n').split('\n').slice(0, MAX_LINES);
  const b = after.replace(/\r\n?/g, '\n').split('\n').slice(0, MAX_LINES);
  if (!before) a.length = 0;
  if (!after) b.length = 0;
  const n = a.length;
  const m = b.length;
  // lcs[i][j]: the longest common run of a[i..] and b[j..]
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const all: { op: 'same' | 'del' | 'add'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      all.push({ op: 'same', text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) all.push({ op: 'del', text: a[i++]! });
    else all.push({ op: 'add', text: b[j++]! });
  }
  while (i < n) all.push({ op: 'del', text: a[i++]! });
  while (j < m) all.push({ op: 'add', text: b[j++]! });
  // unchanged runs far from a change fold into "n unchanged lines"
  const near = all.map((_, k) => all.slice(Math.max(0, k - CONTEXT), k + CONTEXT + 1).some((x) => x.op !== 'same'));
  const out: DiffLine[] = [];
  for (let k = 0; k < all.length; k++) {
    if (all[k]!.op !== 'same' || near[k]) out.push(all[k]!);
    else {
      const last = out[out.length - 1];
      if (last && last.op === 'gap') last.count++;
      else out.push({ op: 'gap', count: 1 });
    }
  }
  return out;
}
