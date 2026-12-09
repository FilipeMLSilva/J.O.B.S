// Pure rendering of the local decision model's status, for `J.O.B.S: Local decisions`.

import type { KindStatus, RlcdStatus } from './ports.js';

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

/** One line per kind: what it is doing and why. */
export function kindLine(k: KindStatus, target: number): string {
  switch (k.state) {
    case 'not_enough_data': {
      const have = Math.min(k.train ?? 0, k.calibration ?? 0, k.evaluated ?? 0);
      return `not enough data yet (${k.labelled} labelled; each of the 3 splits needs ${k.needed ?? '?'}, the smallest has ${have}). Always asks.`;
    }
    case 'always_ask':
      return `always asks: held-out accuracy ${pct(k.accuracy ?? 0)} has not cleared the ${pct(target)} target with confidence.`;
    case 'calibrated':
      return `calibrated at ${(k.threshold ?? 0).toFixed(3)}: acts at or above it, ${pct(k.accuracy ?? 0)} right on ${k.covered ?? 0} held-out decisions (lower bound ${pct(k.wilson_lower ?? 0)}).`;
  }
}

/**
 * The calibration detail for one kind, from numbers the sidecar computed on held-out rows (nothing is
 * estimated here): Brier score, the current threshold, and the reliability table (stated probability
 * bin against observed accuracy, with counts). Below the minimum it says so and shows no numbers.
 */
export function calibrationLines(k: KindStatus, minEvaluated: number): string[] {
  if (k.state === 'not_enough_data' || k.brier == null) {
    const have = k.evaluated ?? 0;
    return [`  - Calibration: not enough data yet (${have} held-out of the ${k.needed ?? minEvaluated} needed).`];
  }
  const threshold = k.state === 'calibrated' && k.threshold != null ? k.threshold.toFixed(3) : 'none (no threshold clears the target)';
  const lines = [`  - Brier score ${k.brier.toFixed(3)} (0 is perfect, lower is better) on ${k.evaluated ?? 0} held-out decisions. Current threshold: ${threshold}.`];
  if (k.reliability.length > 0) {
    lines.push(
      '  - Reliability (what it stated against how often it was right):',
      '',
      '    | Stated | Decisions | Mean stated | Observed right |',
      '    | --- | ---: | ---: | ---: |',
      ...k.reliability.map((b) => `    | ${b.lo.toFixed(1)} to ${b.hi.toFixed(1)} | ${b.n} | ${pct(b.mean_stated)} | ${pct(b.accuracy)} |`),
      '',
    );
  }
  return lines;
}

export function statusMarkdown(status: RlcdStatus): string {
  const lines = [
    '# Local decisions',
    '',
    status.enabled
      ? 'On: a calibrated kind may act alone. Every action is logged first as `decided_by: model`.'
      : 'Off (`jobs.localDecisions.enabled`): every decision asks you.',
    '',
    `Target accuracy ${pct(status.target)}. A kind needs at least ${status.minEvaluated} held-out decisions to prove it. ${status.ledgerRows} ledger rows read.`,
    '',
    '## Kinds',
    '',
  ];
  for (const k of status.kinds) {
    const feeds = k.accepts && k.accepts.length > 1 ? ` (learns from: ${k.accepts.join(', ')})` : '';
    lines.push(`- **${k.kind}**${feeds}: ${kindLine(k, status.target)}`, ...calibrationLines(k, status.minEvaluated));
  }
  if (status.askOnly?.length || status.poAskOnly) {
    lines.push('', '## Always ask', '');
    for (const a of status.askOnly ?? []) lines.push(`- **${a.kind}**: ask-only, ${a.why}.`);
    if (status.poAskOnly) lines.push(`- **PO interpretations**: ask-only. ${status.poAskOnly}`);
  }
  if (status.lastAutomatic) {
    lines.push(
      '',
      '## Last automatic decision',
      '',
      `${status.lastAutomatic.ticketId} (\`${status.lastAutomatic.ledgerRowId}\`). Run **J.O.B.S: Undo last automatic decision** to take it back: it is counted as a wrong pick and the question comes back to you when the run can still use it.`,
    );
  }
  lines.push(
    '',
    'Posting, Jira or Confluence writes, merging and security tickets always ask, whatever the model says.',
  );
  return lines.join('\n') + '\n';
}
