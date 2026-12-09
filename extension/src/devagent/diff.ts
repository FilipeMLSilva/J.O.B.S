// E2: a small line diff, used for the summary (line counts) and for the text
// the secret scan reads. Not a patch generator: it never writes anything.

export interface LineCounts {
  added: number;
  removed: number;
}

const MAX_LCS_CELLS = 4_000_000;

function lines(text: string): string[] {
  if (text === '') return [];
  const out = text.split(/\r?\n/);
  if (out[out.length - 1] === '') out.pop();
  return out;
}

/** Ops over lines: ' ' kept, '-' removed, '+' added. Falls back to replace-all for huge inputs. */
function ops(a: string[], b: string[]): { op: ' ' | '-' | '+'; text: string }[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const head = a.slice(0, start).map((text) => ({ op: ' ' as const, text }));
  const tail = a.slice(endA).map((text) => ({ op: ' ' as const, text }));
  let mid: { op: ' ' | '-' | '+'; text: string }[] = [];
  if (midA.length * midB.length > MAX_LCS_CELLS) {
    mid = [...midA.map((text) => ({ op: '-' as const, text })), ...midB.map((text) => ({ op: '+' as const, text }))];
  } else {
    const w = midB.length + 1;
    const t = new Uint32Array((midA.length + 1) * w);
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        t[i * w + j] = midA[i] === midB[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        mid.push({ op: ' ', text: midA[i] });
        i++;
        j++;
      } else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) mid.push({ op: '-', text: midA[i++] });
      else mid.push({ op: '+', text: midB[j++] });
    }
    while (i < midA.length) mid.push({ op: '-', text: midA[i++] });
    while (j < midB.length) mid.push({ op: '+', text: midB[j++] });
  }
  return [...head, ...mid, ...tail];
}

export function lineCounts(before: string, after: string): LineCounts {
  const o = ops(lines(before), lines(after));
  return { added: o.filter((x) => x.op === '+').length, removed: o.filter((x) => x.op === '-').length };
}

/** A unified-style diff (changed lines only, no hunks) for one file. */
export function diffText(path: string, before: string | undefined, after: string): string {
  const o = ops(lines(before ?? ''), lines(after)).filter((x) => x.op !== ' ');
  const header = [`--- ${before === undefined ? '/dev/null' : `a/${path}`}`, `+++ b/${path}`];
  return [...header, ...o.map((x) => `${x.op}${x.text}`)].join('\n');
}
