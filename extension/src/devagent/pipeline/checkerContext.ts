// a
// changed source file too long for the checker's prompt is shown as the parts the change touched (each hunk with lines around it), not as its first
// 20 000 characters. Pure.

/** The new-file line ranges (1-based, inclusive) the diff of `path` touches. Empty when the diff does not name the file. */
export function changedLines(diff: string, path: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  const norm = path.replace(/\\/g, '/');
  let inFile = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inFile = line.endsWith(` b/${norm}`);
      continue;
    }
    if (!inFile) continue;
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      const from = Number(m[1]);
      const n = m[2] === undefined ? 1 : Number(m[2]);
      out.push({ from, to: from + Math.max(n, 1) - 1 });
    }
  }
  return out;
}

/**
 * The file as the checker sees it when it is longer than `max` characters: its changed ranges with `around` lines either side, merged, each gap said in
 * one line, in at most `max` characters. `whole`: every changed range fits (the checker saw all of the change). Undefined when the diff names no range.
 */
export function changedExcerpt(content: string, diff: string, path: string, max: number, around = 60): { text: string; whole: boolean } | undefined {
  const ranges = changedLines(diff, path);
  if (!ranges.length) return undefined;
  const lines = content.split('\n');
  const merged: { from: number; to: number }[] = [];
  for (const r of ranges.map((x) => ({ from: Math.max(1, x.from - around), to: Math.min(lines.length, x.to + around) })).sort((a, b) => a.from - b.from)) {
    const last = merged[merged.length - 1];
    if (last && r.from <= last.to + 1) last.to = Math.max(last.to, r.to);
    else merged.push({ ...r });
  }
  const parts: string[] = [];
  let used = 0;
  let whole = true;
  let at = 1;
  for (const r of merged) {
    if (r.from > at) parts.push(`... (lines ${at}-${r.from - 1} unchanged, not shown)`);
    const chunk = lines.slice(r.from - 1, r.to).map((l, i) => `${r.from + i}: ${l}`).join('\n');
    if (used + chunk.length > max) {
      whole = false;
      parts.push(`... (lines ${r.from}-${lines.length} not shown: over the size the checker reads)`);
      at = lines.length + 1;
      break;
    }
    parts.push(chunk);
    used += chunk.length;
    at = r.to + 1;
  }
  if (at <= lines.length) parts.push(`... (lines ${at}-${lines.length} unchanged, not shown)`);
  return { text: `(excerpt: the parts of this file the change touched, with line numbers)\n${parts.join('\n')}`, whole };
}
