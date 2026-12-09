// The Jira `ResearchSource`. It reads the ticket's latest comments, linked issues, sub-tasks and attachments
// (the client does ONE issue GET) and hands them over as `ResearchBlock`s that already went through the safety pass:
//   1. the secret scan (`record/masking.ts`, the TS twin of jobs-guard's scanner): found -> masked, flag `secret-redacted`;
//   2. injection markers (`injection.ts`): found -> text KEPT, flag `injection-suspect`;
//   3. caps: per comment, per source and in total (`budget.maxChars`): cut -> flag `truncated`;
//   4. attachments: binary or large ones are listed by name only (`skipped-binary` / `skipped-size`).
// A Confluence link in the ticket text becomes a reference block (never fetched). `gather` never throws: a failure returns [] (or the
// blocks gathered so far) and files ONE report per episode through the Jira episode reporter. No token, host or credential is put in a
// block or a report. No `vscode` import.

import { EpisodeReporter } from '../github/episodes.js';
import type { JiraReadPort } from '../jira/types.js';
import { attachmentSkip, DEFAULT_ATTACHMENT_MAX_BYTES, type JiraAttachment, type JiraResearchContext } from '../jira/research.js';
import { containsProbableSecret, maskSecrets } from '../record/masking.js';
import { detectInjection } from './injection.js';
import type { ResearchBlock, ResearchBudget, ResearchFlag, ResearchSource, ResearchSourceId, ResearchTicket } from './sources.js';

/** The caps and counts. Every one is a decision for the user; the defaults are conservative so a prompt stays small. */
export interface JiraContextOptions {
  /** The latest comments read (newest first). Default 10. */
  maxComments: number;
  /** Characters kept of ONE comment. Default 1500. */
  maxCommentChars: number;
  /** Characters kept of all comments together. Default 6000. */
  maxCommentsChars: number;
  /** Linked issues and sub-tasks listed (each). Default 20. */
  maxLinks: number;
  maxSubtasks: number;
  /** Attachments listed. Default 20. */
  maxAttachments: number;
  /** Attachments whose content is downloaded at most. Default 5. */
  maxAttachmentReads: number;
  /** Largest attachment (bytes) that is downloaded. Default 50 000. */
  attachmentMaxBytes: number;
  /** Characters kept of ONE attachment's text. Default 6000. */
  maxAttachmentChars: number;
  /** Characters kept of all attachment text together. Default 10 000. */
  maxAttachmentsChars: number;
  /** Where a failure is reported (once per episode). Default: the Jira episode reporter. */
  episodes?: EpisodeReporter;
}

export const JIRA_CONTEXT_DEFAULTS: Omit<JiraContextOptions, 'episodes'> = {
  maxComments: 10,
  maxCommentChars: 1500,
  maxCommentsChars: 6000,
  maxLinks: 20,
  maxSubtasks: 20,
  maxAttachments: 20,
  maxAttachmentReads: 5,
  attachmentMaxBytes: DEFAULT_ATTACHMENT_MAX_BYTES,
  maxAttachmentChars: 6000,
  maxAttachmentsChars: 10_000,
};

/** The reads the source needs: a `JiraReadPort` or `FakeJira` both fit. */
export type JiraContextReader = Pick<JiraReadPort, 'researchContext' | 'attachmentText'>;

// ---------------------------------------------------------------------------------------------------------------- safety pass

export interface Safe {
  text: string;
  flags: ResearchFlag[];
}

/** Secret scan, then injection scan, on one piece of text. The text is returned masked; it is NOT cut here. */
export function safetyPass(text: string): Safe {
  const flags: ResearchFlag[] = [];
  let out = text;
  if (containsProbableSecret(out)) {
    out = maskSecrets(out);
    flags.push('secret-redacted');
  }
  if (detectInjection(out).length > 0) flags.push('injection-suspect');
  return { text: out, flags };
}

/** A label (title, ref) is masked too, but never flagged for injection: a name is not a prompt. Returns the masked label and whether it changed. */
function safeLabel(s: string): { text: string; redacted: boolean } {
  return containsProbableSecret(s) ? { text: maskSecrets(s), redacted: true } : { text: s, redacted: false };
}

function cut(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, Math.max(0, max - 1))}…`, truncated: true };
}

const add = (flags: ResearchFlag[], f: ResearchFlag): void => {
  if (!flags.includes(f)) flags.push(f);
};

// ------------------------------------------------------------------------------------------------------------------ Confluence

const URL_RE = /https?:\/\/[^\s<>()\[\]"'|]+/gi;

/** The page title or id of each Confluence link in `text` (no host, nothing fetched), in order of appearance, without repeats. */
export function confluenceRefs(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    let u: URL;
    try {
      u = new URL(m[0].replace(/[.,;:!?]+$/, ''));
    } catch {
      continue;
    }
    const path = decodeURIComponent(u.pathname.replace(/\+/g, '%20'));
    let ref: string | undefined;
    const display = /\/display\/[^/]+\/([^/]+)/.exec(path);
    const spaces = /\/spaces\/[^/]+\/pages\/(\d+)(?:\/([^/]+))?/.exec(path);
    const pageId = u.searchParams.get('pageId');
    if (display) ref = display[1];
    else if (spaces) ref = spaces[2] ? spaces[2].replace(/[+_]/g, ' ') : spaces[1];
    else if (/\/viewpage\.action$/.test(path) && pageId && /^\d+$/.test(pageId)) ref = pageId;
    if (ref && !seen.has(ref)) {
      seen.add(ref);
      out.push(ref);
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------------------ source

const day = (iso: string): string => (/^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : '');
const bytes = (n: number): string => (n >= 1024 ? `${(n / 1024).toFixed(n >= 10_240 ? 0 : 1)} KB` : `${n} B`);

export function jiraContextSource(jira: JiraContextReader, options: Partial<JiraContextOptions> = {}): ResearchSource {
  const o: JiraContextOptions = { ...JIRA_CONTEXT_DEFAULTS, ...options };
  const episodes = options.episodes ?? new EpisodeReporter('jira');

  const report = (stage: string): void => {
    try {
      episodes.file('access', { outcome: 'gave-up', attempts: 1, via: 'none', stage });
    } catch {
      // reporting never breaks the source
    }
  };

  return {
    id: 'jira-context',
    async gather(ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      try {
        if (signal?.aborted) return [];
        return await build(jira, o, ticket, budget, signal, report);
      } catch {
        report('research');
        return [];
      }
    },
  };
}

async function build(jira: JiraContextReader, o: JiraContextOptions, ticket: ResearchTicket, budget: ResearchBudget, signal: AbortSignal | undefined, report: (stage: string) => void): Promise<ResearchBlock[]> {
  let ctx: JiraResearchContext;
  try {
    ctx = await jira.researchContext(ticket.key, { maxComments: o.maxComments });
  } catch {
    report('research');
    return [];
  }

  let remaining = Math.max(0, budget.maxChars);
  let dropped = false;
  const blocks: ResearchBlock[] = [];

  /** Makes a block: label masking, the safety pass, the per-block and per-source caps, then the total budget. */
  const push = (source: ResearchSourceId, rawTitle: string, rawText: string, rawRef: string | undefined, base: ResearchFlag[], caps: { block: number; sourceLeft: { n: number } }): void => {
    if (remaining <= 0 && rawText !== '') {
      dropped = true;
      return;
    }
    const title = safeLabel(rawTitle);
    const ref = rawRef === undefined ? undefined : safeLabel(rawRef);
    const safe = safetyPass(rawText);
    const flags: ResearchFlag[] = [...base];
    for (const f of safe.flags) add(flags, f);
    if (title.redacted || ref?.redacted) add(flags, 'secret-redacted');
    const limit = Math.max(0, Math.min(caps.block, caps.sourceLeft.n, remaining));
    if (limit === 0 && safe.text !== '') {
      dropped = true;
      return;
    }
    const c = cut(safe.text, limit);
    if (c.truncated) add(flags, 'truncated');
    caps.sourceLeft.n -= c.text.length;
    remaining -= c.text.length;
    blocks.push({ source, title: title.text, text: c.text, ...(ref ? { ref: ref.text } : {}), flags });
  };

  // Comments, newest first.
  const commentCap = { n: o.maxCommentsChars };
  for (const c of ctx.comments.slice(0, o.maxComments)) {
    const who = c.author || 'unknown';
    const when = day(c.created);
    const title = `Comment by ${who}${when ? `, ${when}` : ''}`;
    push('jira-comments', title, c.body, ticket.key, c.jobsWritten ? ['jobs-written'] : [], { block: o.maxCommentChars, sourceLeft: commentCap });
  }

  // Linked issues and sub-tasks: reference lines, short.
  const linkCap = { n: o.maxLinks * 300 };
  for (const l of ctx.links.slice(0, o.maxLinks)) push('jira-links', `${l.key} (${l.relation})`, `${l.summary}${l.status ? ` [${l.status}]` : ''}`, l.key, [], { block: 300, sourceLeft: linkCap });
  const subCap = { n: o.maxSubtasks * 300 };
  for (const s of ctx.subtasks.slice(0, o.maxSubtasks)) push('jira-subtasks', `${s.key} (sub-task)`, `${s.summary}${s.status ? ` [${s.status}]` : ''}`, s.key, [], { block: 300, sourceLeft: subCap });

  // Attachments: every one listed; content only for a few small text-like ones.
  const attCap = { n: o.maxAttachmentsChars };
  let reads = 0;
  const attTexts: string[] = [];
  for (const a of ctx.attachments.slice(0, o.maxAttachments)) {
    if (signal?.aborted) break;
    const title = `Attachment ${a.filename || a.id} (${a.mimeType || 'unknown type'}, ${bytes(a.size)})`;
    const skip = attachmentSkip(a, o.attachmentMaxBytes);
    if (skip) {
      push('jira-attachments', title, '', a.filename || a.id, [skip], { block: 0, sourceLeft: attCap });
      continue;
    }
    if (reads >= o.maxAttachmentReads) {
      push('jira-attachments', title, '', a.filename || a.id, ['skipped-size'], { block: 0, sourceLeft: attCap });
      continue;
    }
    reads++;
    const text = await readAttachment(jira, a, o, report);
    if (text !== undefined) attTexts.push(text);
    push('jira-attachments', title, text ?? '', a.filename || a.id, [], { block: o.maxAttachmentChars, sourceLeft: attCap });
  }

  // Confluence links in the ticket's own text, the comments and the attachments: references only, never fetched.
  const pool = [ticket.description, ...ctx.comments.map((c) => c.body), ...attTexts].join('\n');
  for (const ref of confluenceRefs(pool)) {
    const r = safeLabel(ref);
    blocks.push({ source: 'jira-links', title: 'Confluence page', text: '', ref: r.text, flags: r.redacted ? ['secret-redacted'] : [] });
  }

  if (dropped && blocks.length > 0) add(blocks[blocks.length - 1]!.flags, 'truncated');
  return blocks;
}

async function readAttachment(jira: JiraContextReader, a: JiraAttachment, o: JiraContextOptions, report: (stage: string) => void): Promise<string | undefined> {
  try {
    return await jira.attachmentText(a, o.attachmentMaxBytes);
  } catch {
    report('research-attachment');
    return undefined;
  }
}
