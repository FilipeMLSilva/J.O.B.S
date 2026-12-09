// A Self-Review finding is dropped on the writer's rebuttal only with EVIDENCE the code has checked. 2.4.4 passed the writer's
// "already handled at line 12" to the reviewer model, which could drop the finding on that word alone (same model family, agreement bias).
// Now: the rebuttal must cite a file and a line range that EXIST in a file Review was given whole; code pulls those lines out of the file itself and
// shows them to the reviewer as the verified evidence; a finding about a file no verified citation covers is never dropped (it is put back).
// The full loop redesign (disputes to the Planner, then the person) is 2.5.0 B5, not here. `vscode`-free.

import type { SelfReviewFinding } from './selfReview.js';

export interface Citation {
  /** The path as Review was shown it. */
  path: string;
  start: number;
  end: number;
  /** The cited lines, read by code from the file, numbered. */
  excerpt: string;
}

const MAX_RANGE = 200;
const MAX_EXCERPT = 3_000;

/** `repo: path` (a multi-repo run) and `path` are the same file for a citation. */
const bare = (p: string): string => p.replace(/^.+?: /, '').replace(/\\/g, '/').replace(/^\.\//, '');

// path:12  path:12-20  path#L12-L20  path line 12  path lines 12-20  path (lines 12-20)
const CITE = /(?<![\w./@-])((?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z0-9]{1,8})(?:\s*[:#]\s*L?|\s*\(\s*lines?\s+|\s+(?:at\s+)?lines?\s+|\s+L)(\d+)(?:\s*(?:-|–|\.\.|to)\s*L?(\d+))?/gi;

/**
 * The citations in `answer` that are real: the file is one of `sources` (the files Review was given whole) and the line range lies inside it. Anything else
 * (no file, a file Review was not given, lines past the end, a range over 200 lines) is `rejected`, with why.
 */
export function verifyRebuttal(answer: string, sources: readonly { path: string; content: string }[]): { cited: Citation[]; rejected: string[] } {
  const cited: Citation[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  for (const m of answer.matchAll(CITE)) {
    const file = bare(m[1]!);
    const start = Number(m[2]);
    const end = m[3] === undefined ? start : Number(m[3]);
    const label = `${file}:${start}${end !== start ? `-${end}` : ''}`;
    if (seen.has(label)) continue;
    seen.add(label);
    const src = sources.find((s) => bare(s.path) === file);
    if (!src) {
      rejected.push(`${label} (that file was not in what Review was given)`);
      continue;
    }
    const lines = src.content.replace(/\r?\n$/, '').split(/\r?\n/);
    if (!(start >= 1 && end >= start && end <= lines.length)) {
      rejected.push(`${label} (the file has ${lines.length} lines)`);
      continue;
    }
    if (end - start >= MAX_RANGE) {
      rejected.push(`${label} (a range of more than ${MAX_RANGE} lines is not evidence)`);
      continue;
    }
    const excerpt = lines
      .slice(start - 1, end)
      .map((l, i) => `${start + i}: ${l}`)
      .join('\n')
      .slice(0, MAX_EXCERPT);
    cited.push({ path: src.path, start, end, excerpt });
  }
  return { cited, rejected };
}

/** What the reviewer is given as the writer's answer: the answer itself, then the lines it cited, read by code. */
export function rebuttalText(answer: string, cited: readonly Citation[]): string {
  return [
    answer.trim(),
    '',
    'Evidence checked by the pipeline (the lines the answer cites, read from the files Review was given; judge the finding against THESE lines, not against the answer):',
    ...cited.map((c) => `${c.path} lines ${c.start}-${c.end}:\n${c.excerpt}`),
  ].join('\n');
}

const wordsOf = (s: string): Set<string> => new Set(s.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);

/** The same finding in two reviews: the same file and the same line, or about the same words. */
export function sameFinding(a: SelfReviewFinding, b: SelfReviewFinding): boolean {
  if ((a.file ?? '') !== (b.file ?? '')) return false;
  if (a.line !== undefined && a.line === b.line) return true;
  const x = wordsOf(a.problem);
  const y = wordsOf(b.problem);
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared > 0 && shared / Math.min(x.size, y.size) >= 0.6;
}

/**
 * After a rebuttal review: a blocking finding of the previous round that the reviewer no longer reports is DROPPED only when a verified citation covers its
 * file; otherwise it is put back, unchanged, and named in `kept`. The reviewer's agreement is necessary (it must not report the finding again), the
 * evidence is necessary too.
 */
export function keepUnlessCovered(now: readonly SelfReviewFinding[], before: readonly SelfReviewFinding[], cited: readonly Citation[]): { findings: SelfReviewFinding[]; kept: SelfReviewFinding[]; dropped: SelfReviewFinding[] } {
  const covered = new Set(cited.map((c) => bare(c.path)));
  const kept: SelfReviewFinding[] = [];
  const dropped: SelfReviewFinding[] = [];
  for (const prev of before.filter((f) => f.severity === 'blocking')) {
    if (now.some((f) => sameFinding(prev, f))) continue;
    if (prev.file !== undefined && covered.has(bare(prev.file))) dropped.push(prev);
    else kept.push(prev);
  }
  return { findings: [...now, ...kept], kept, dropped };
}
