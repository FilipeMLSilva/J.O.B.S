// An McpToolCaller decorator that makes Confluence provenance structural (Jira writes go through jira/client.ts, which marks every
// text itself): wrap the real caller once and no write tool call can leave unmarked. Reads pass through untouched; a write with no
// run id, or with no text field that can carry the marker, is refused rather than sent unmarked.

import type { McpToolCaller } from '../live/ports.js';
import { assertRunId, markWrite, type MarkerFormat } from './marker.js';

const READ_RE = /^confluence_(get|search|list|read|download|batch_get|find|lookup)/;
const SYSTEM_RE = /^confluence_/;

/** Text fields a write tool carries, in the order the marker is applied to the first present. */
const BODY_FIELDS = ['description', 'comment', 'body', 'content', 'text', 'value'] as const;

/** True when `tool` belongs to Confluence and is not a known read. */
export function isAtlassianWrite(tool: string): boolean {
  return SYSTEM_RE.test(tool) && !READ_RE.test(tool);
}

export class ProvenanceMcpCaller implements McpToolCaller {
  constructor(
    private readonly inner: McpToolCaller,
    private readonly runId: () => string | undefined,
    private readonly format: MarkerFormat = 'markdown',
  ) {}

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!isAtlassianWrite(name)) {
      return this.inner.callTool(name, args);
    }
    const runId = assertRunId(this.runId());
    const next = { ...args };
    const field = BODY_FIELDS.find((f) => typeof next[f] === 'string');
    if (field) {
      next[field] = markWrite(next[field] as string, runId, this.format);
    } else {
      throw new Error(`refused: write tool '${name}' has no text field to carry the provenance marker`);
    }
    return this.inner.callTool(name, next);
  }
}
