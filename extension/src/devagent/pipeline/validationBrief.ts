// The Validation
// question opens with a plain account of the change, built by code from what the run already holds (no model call, the same input gives the same text):
// why (the ticket), what (the writer's summary), where (each file, with its lines as they were and as they are now), and what for (each acceptance
// criterion with Self-Review's verdict on it). Pure. No `vscode` import.

export interface BriefCriterion {
  text: string;
  /** Self-Review's verdict; absent: not judged in this run. */
  met?: boolean;
  note?: string;
}

export interface BriefInput {
  ticket: { title: string; description: string };
  /** The writer's own summary of the change. */
  summary: string;
  files: readonly { repo?: string; path: string; added: number; removed: number }[];
  diff: string;
  criteria: readonly BriefCriterion[];
}

const MAX_FILES = 6;
const MAX_LINES_PER_FILE = 3;
const MAX_CODE = 110;

const code = (s: string): string => {
  const t = s.trim().replace(/\s+/g, ' ');
  return `\`${(t.length > MAX_CODE ? `${t.slice(0, MAX_CODE - 1)}…` : t).replace(/`/g, "'")}\``;
};

/** A line worth showing: not blank, not only brackets or punctuation, not a lone import. */
const telling = (s: string): boolean => {
  const t = s.trim();
  return t.length >= 4 && /[A-Za-z0-9]/.test(t) && !/^[\s{}()[\];,]*$/.test(t) && !/^(import|from|export \{|\} from)\b/.test(t);
};

/** Per file, the lines the change replaced (as they were, as they are), then what it only added or only removed. */
export function changedLines(diff: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let file: string | undefined;
  let minus: string[] = [];
  let plus: string[] = [];
  const flush = (): void => {
    if (!file) return;
    const lines = out.get(file) ?? [];
    const was = minus.filter(telling);
    const now = plus.filter(telling);
    const n = Math.max(was.length, now.length);
    for (let i = 0; i < n && lines.length < MAX_LINES_PER_FILE; i++) {
      if (was[i] !== undefined && now[i] !== undefined) lines.push(`was ${code(was[i]!)}, now ${code(now[i]!)}`);
      else if (now[i] !== undefined) lines.push(`added ${code(now[i]!)}`);
      else lines.push(`removed ${code(was[i]!)}`);
    }
    out.set(file, lines);
    minus = [];
    plus = [];
  };
  for (const l of diff.split('\n')) {
    if (l.startsWith('diff --git ')) {
      flush();
      file = /\sb\/(.+)$/.exec(l)?.[1];
      continue;
    }
    if (l.startsWith('+++ ')) {
      const p = l.slice(4).replace(/^b\//, '');
      if (p !== '/dev/null') file = p;
      continue;
    }
    if (l.startsWith('--- ') || l.startsWith('@@') || l.startsWith('index ')) {
      flush();
      continue;
    }
    if (l.startsWith('-')) {
      if (plus.length) flush();
      minus.push(l.slice(1));
    } else if (l.startsWith('+')) plus.push(l.slice(1));
    else flush();
  }
  flush();
  return out;
}

const firstSentences = (text: string, max: number): string => {
  const t = text.replace(/[#*_>`]/g, '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > max / 3 ? cut.slice(0, end + 1) : `${cut.replace(/\s\S*$/, '')}…`;
};

/** The "What was done and why" section of the Validation question. */
export function validationBrief(i: BriefInput): string {
  const out: string[] = ['## What was done and why', ''];
  const why = firstSentences(i.ticket.description, 280);
  out.push(`**Why:** ${i.ticket.title.trim()}${why ? `. ${why}` : ''}`.replace(/\.\./g, '.'));
  const what = i.summary.replace(/\s+/g, ' ').trim();
  if (what) out.push('', `**What was done:** ${what}`);
  const lines = changedLines(i.diff);
  if (i.files.length) {
    out.push('', '**Where:**');
    for (const f of i.files.slice(0, MAX_FILES)) {
      out.push(`- ${f.repo ? `${f.repo}: ` : ''}${f.path} (+${f.added} -${f.removed})`);
      const key = [...lines.keys()].find((k) => k === f.path || k.endsWith(`/${f.path}`) || f.path.endsWith(`/${k}`));
      for (const l of key ? lines.get(key)! : []) out.push(`  - ${l}`);
    }
    if (i.files.length > MAX_FILES) out.push(`- … and ${i.files.length - MAX_FILES} more file(s)`);
  }
  if (i.criteria.length) {
    const met = i.criteria.filter((c) => c.met === true).length;
    const judged = i.criteria.filter((c) => c.met !== undefined).length;
    out.push('', `**So that (the acceptance criteria${judged ? `, ${met} of ${i.criteria.length} met by Self-Review` : ', not judged in this run'}):**`);
    i.criteria.forEach((c, n) => out.push(`- ${c.met === true ? '✓' : c.met === false ? '✗' : '·'} ${n + 1}. ${c.text.replace(/\s+/g, ' ').trim()}${c.note ? `: ${c.note.replace(/\s+/g, ' ').trim()}` : ''}`));
  }
  out.push('', 'To judge it: read the lines above against the criteria, or open the Changes tab to see each file with its changes as you would before a commit.');
  return out.join('\n');
}
