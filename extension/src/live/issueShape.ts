// One reader for a Jira issue. REST (J.O.B.S's own client) answers NESTED under `fields`; the flat shape (`summary`, `description`,
// `status`, `labels` at the top level, which the Atlassian MCP gave on Data Center) is still read first, so a recorded flat
// answer keeps working. Neither breaks.

export interface IssueView {
  summary: string;
  description: string;
  labels: string[];
  status: string;
  /** The issue type's name (`Bug`, `Story`), absent when not read. */
  type?: string;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A label list whose entries are strings (Data Center) or `{name}` objects. */
function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => (typeof entry === 'string' ? entry : text((entry as { name?: unknown } | null)?.name))).filter((name) => name.length > 0);
}

/** A status that is a plain string (flat) or `{name}` (nested, or flat on some servers). */
function statusName(value: unknown): string {
  return typeof value === 'string' ? value : text((value as { name?: unknown } | null | undefined)?.name);
}

export function readIssue(issue: unknown): IssueView {
  const flat = (issue && typeof issue === 'object' ? issue : {}) as Record<string, unknown>;
  const nested = (flat.fields && typeof flat.fields === 'object' ? flat.fields : {}) as Record<string, unknown>;
  const flatLabels = labelNames(flat.labels);
  const type = statusName(flat.issuetype) || statusName(nested.issuetype);
  return {
    summary: text(flat.summary) || text(nested.summary),
    description: text(flat.description) || text(nested.description),
    labels: flatLabels.length > 0 ? flatLabels : labelNames(nested.labels),
    status: statusName(flat.status) || statusName(nested.status),
    ...(type ? { type } : {}),
  };
}
