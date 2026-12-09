// What the pipeline's research step reads from one ticket besides its summary and description: the latest comments,
// the linked issues, the sub-tasks and the attachments. Pure shaping of the ONE issue GET (`fields=comment,issuelinks,subtasks,attachment`)
// into plain data, plus the rule for which attachments may be downloaded. vscode-free, no network.

import { hasProvenanceMarker } from '../provenance/index.js';
import { wikiToMarkdown } from './wikiToMarkdown.js';

export const RESEARCH_FIELDS = ['comment', 'issuelinks', 'subtasks', 'attachment'] as const;
/** The latest comments kept, newest first. */
export const DEFAULT_MAX_COMMENTS = 20;
/** An attachment is downloaded only when it is at most this many bytes. */
export const DEFAULT_ATTACHMENT_MAX_BYTES = 50_000;

export interface JiraComment {
  id: string;
  /** Display name; '' when Jira gave none. */
  author: string;
  /** ISO time as Jira gave it. */
  created: string;
  /** Markdown (Jira wiki converted). */
  body: string;
  /** The J.O.B.S provenance marker is in the body (the comment was written by a pipeline run). */
  jobsWritten: boolean;
}

export interface JiraIssueLink {
  key: string;
  /** The link type's name, e.g. "Blocks". */
  type: string;
  direction: 'outward' | 'inward';
  /** What this ticket is to the other one, e.g. "blocks" or "is blocked by". */
  relation: string;
  summary: string;
  status: string;
}

export interface JiraSubtask {
  key: string;
  summary: string;
  status: string;
}

export interface JiraAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  /** The Jira instance of its ticket (several instances); set by the client's read. */
  instance?: string;
}

export interface JiraResearchContext {
  /** Newest first, at most `maxComments`. */
  comments: JiraComment[];
  links: JiraIssueLink[];
  subtasks: JiraSubtask[];
  attachments: JiraAttachment[];
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The issue GET (nested REST v2 shape) as research data. Tolerant: a missing or odd field gives an empty list. */
export function researchFromIssue(issue: unknown, maxComments = DEFAULT_MAX_COMMENTS): JiraResearchContext {
  const f = obj(obj(issue).fields);
  const all = arr(obj(f.comment).comments).map((c): JiraComment => {
    const o = obj(c);
    const raw = str(o.body);
    return { id: String(o.id ?? ''), author: str(obj(o.author).displayName) || str(obj(o.author).name), created: str(o.created), body: wikiToMarkdown(raw), jobsWritten: hasProvenanceMarker(raw) };
  });
  const comments = all.slice(-Math.max(0, maxComments)).reverse();
  const links = arr(f.issuelinks)
    .map((l): JiraIssueLink | undefined => {
      const o = obj(l);
      const type = obj(o.type);
      const out = obj(o.outwardIssue);
      const inn = obj(o.inwardIssue);
      const other = str(out.key) ? out : inn;
      if (!str(other.key)) return undefined;
      const outward = other === out;
      const fields = obj(other.fields);
      return { key: str(other.key), type: str(type.name), direction: outward ? 'outward' : 'inward', relation: str(outward ? type.outward : type.inward) || str(type.name), summary: str(fields.summary), status: str(obj(fields.status).name) };
    })
    .filter((l): l is JiraIssueLink => l !== undefined);
  const subtasks = arr(f.subtasks)
    .map((s): JiraSubtask => ({ key: str(obj(s).key), summary: str(obj(obj(s).fields).summary), status: str(obj(obj(obj(s).fields).status).name) }))
    .filter((s) => s.key);
  const attachments = arr(f.attachment)
    .map((a): JiraAttachment => ({ id: String(obj(a).id ?? ''), filename: str(obj(a).filename), mimeType: str(obj(a).mimeType), size: Number(obj(a).size) || 0 }))
    .filter((a) => a.id);
  return { comments, links, subtasks, attachments };
}

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|log|xml|ya?ml)$/i;
const TEXT_MIME = /^(text\/|application\/(json|xml|x-yaml|yaml|x-ndjson)\b)|\+(json|xml)$/i;

/** Text-like by type (text/*, json, xml, yaml) or, when Jira's type is the generic octet-stream or empty, by file extension. */
export function isTextLike(mimeType: string, filename: string): boolean {
  const mime = mimeType.trim().toLowerCase();
  if (TEXT_MIME.test(mime)) return true;
  if (mime === '' || mime === 'application/octet-stream') return TEXT_EXT.test(filename);
  return false;
}

/** Why an attachment's content is not read, or undefined when it may be. */
export function attachmentSkip(a: JiraAttachment, maxBytes: number): 'skipped-binary' | 'skipped-size' | undefined {
  if (!isTextLike(a.mimeType, a.filename)) return 'skipped-binary';
  if (a.size > maxBytes) return 'skipped-size';
  return undefined;
}
