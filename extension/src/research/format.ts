// Pure formatting for C5. Cost is shown in the units that are actually
// counted (model requests and characters sent). A dollar figure is never
// invented: Copilot via vscode.lm reports none, so it reads "unavailable".

import type { ArchiveAnswer, DocsStatusAnswer, DocsVerifyAnswer, GenerateCost } from './ports.js';

export const PRICE_LINE = 'Cost in money: unavailable (Copilot via vscode.lm reports no dollar figure).';

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function count(n: number): string {
  return n.toLocaleString('en-US');
}

/** The text shown before any model call. Every figure is from the quote; a missing one reads "unavailable". */
export function formatCost(cost: GenerateCost | undefined): string {
  if (!cost || !Number.isFinite(cost.inputChars) || !Number.isFinite(cost.modelRequests)) {
    return `Cost: unavailable (the sidecar did not quote one). ${PRICE_LINE}`;
  }
  const files = cost.files.length;
  const lines = [
    `This sends ${plural(cost.modelRequests, 'model request', 'model requests')} with ${count(cost.inputChars)} characters from ${plural(files, 'file', 'files')}.`,
    'The answer length is not known until the model replies.',
    PRICE_LINE,
  ];
  if (cost.filesSkippedForSecrets > 0) {
    lines.push(`${plural(cost.filesSkippedForSecrets, 'file was', 'files were')} left out because of a probable secret.`);
  }
  return lines.join(' ');
}

export function formatArchive(a: ArchiveAnswer): string {
  const lines = [`# Archive search: ${a.query}`, ''];
  lines.push(`${a.totalHits} match(es) in ${a.searched} archived item(s) (decision ledger, run traces and the editor record).`, '');
  if (a.totalHits === 0) {
    lines.push('Nothing in the archive matches. Try fewer or different words.');
  }
  if (a.tickets.length > 0) {
    lines.push('## Tickets', '');
    for (const t of a.tickets) lines.push(`- **${t.ticketId}**: ${plural(t.hitCount, 'match', 'matches')} (${t.sources.join(', ')})`);
    lines.push('');
  }
  if (a.hits.length > 0) {
    lines.push('## Matches', '');
    for (const h of a.hits) {
      const when = h.at ? ` - ${new Date(h.at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
      lines.push(`- [${h.source}] ${h.title}${when}`, `  > ${h.snippet}`);
    }
    lines.push('');
  }
  for (const note of a.notes) lines.push(`Note: ${note}`);
  return lines.join('\n');
}

export function formatDocsStatus(status: DocsStatusAnswer | undefined, verify: DocsVerifyAnswer | undefined): string {
  const lines: string[] = [];
  if (status) {
    lines.push(
      `Docs index: ${plural(status.fileCount, 'file', 'files')}, ${plural(status.chunkCount, 'chunk', 'chunks')}, ` +
        `last indexed ${status.lastIndexed ?? 'never'}, ${status.staleCount} stale.`,
    );
  } else {
    lines.push('Docs index status: unavailable.');
  }
  lines.push(verify ? `Verify: ${verify.summary}` : 'Verify: unavailable.');
  return lines.join('\n');
}
