// What the Confluence client returns and what the rest of J.O.B.S asks of it. Pure data and one port, vscode-free.
// Symmetrical with jira/types.ts: a read port, a write port, and `ConfluenceWrite { runId }` on every write.
// There is NO delete anywhere in this port, by design (2026-10-28).

export interface ConfluenceUser {
  /** Data Center login name, Cloud account id. */
  name: string;
  displayName: string;
  email?: string;
  key?: string;
}

export interface ConfluenceSpace {
  key: string;
  name: string;
  /** `global`, `personal`, ... */
  type: string;
}

/** One page (or blog post) without its body. */
export interface ConfluencePageRef {
  id: string;
  title: string;
  type: string;
  spaceKey: string;
  /** Version number; 0 when the server did not say. */
  version: number;
  /** Browser address of the page. */
  url: string;
  /** Present on `children`: the parent's id, and how deep below the page asked for (1 = direct child). */
  parentId?: string;
  depth?: number;
}

export type ConfluenceFormat = 'storage' | 'markdown' | 'text';

export interface ConfluencePageContent extends ConfluencePageRef {
  format: ConfluenceFormat;
  /** The body in `format`. */
  body: string;
  /** Last editor's display name and time, when the server said. */
  author?: string;
  updated?: string;
  ancestors: { id: string; title: string }[];
}

export interface ConfluenceSearchHit {
  id: string;
  title: string;
  type: string;
  spaceKey: string;
  url: string;
  excerpt: string;
}

export interface ConfluenceSearchQuery {
  /** A CQL query, or plain words (they become `text ~ "..."`). */
  query: string;
  space?: string;
  limit?: number;
}

export interface ConfluenceComment {
  id: string;
  author: string;
  created: string;
  /** Markdown (storage format converted). */
  body: string;
  /** The J.O.B.S provenance marker is in the body. */
  jobsWritten: boolean;
}

export interface ConfluenceAttachment {
  id: string;
  title: string;
  mediaType: string;
  size: number;
  /** Absolute download address (listed only; this port never downloads). */
  downloadUrl: string;
}

export interface ConfluenceWrite {
  runId: string;
}

export interface ConfluenceReadPort {
  /** The configured address, without a trailing slash; '' when none is set. */
  baseUrl(): string;
  /** 'cloud' for *.atlassian.net, else 'datacenter'. */
  flavor(): 'cloud' | 'datacenter';
  /** Reachability: one cheap call (a page of one space). */
  ping(): Promise<void>;
  currentUser(): Promise<ConfluenceUser>;
  spaces(limit?: number): Promise<ConfluenceSpace[]>;
  search(q: ConfluenceSearchQuery): Promise<ConfluenceSearchHit[]>;
  /** `ref` is a page id or a page address. */
  view(ref: string, format?: ConfluenceFormat): Promise<ConfluencePageContent>;
  children(ref: string, depth?: number): Promise<ConfluencePageRef[]>;
  comments(ref: string): Promise<ConfluenceComment[]>;
  attachments(ref: string): Promise<ConfluenceAttachment[]>;
}

export interface ConfluencePort extends ConfluenceReadPort {
  create(input: { title: string; spaceKey: string; markdown: string; parentId?: string }, write: ConfluenceWrite): Promise<{ id: string; title: string; version: number; url: string }>;
  /** Replaces the body; the version goes up by one. `expectedVersion` makes a stale read a VALIDATION error before anything is sent. */
  update(ref: string, input: { markdown: string; title?: string; expectedVersion?: number }, write: ConfluenceWrite): Promise<{ id: string; title: string; version: number; url: string }>;
  comment(ref: string, markdown: string, write: ConfluenceWrite): Promise<{ id: string }>;
}
