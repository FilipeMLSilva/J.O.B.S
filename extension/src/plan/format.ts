// Pure rendering of a plan as markdown, for `J.O.B.S: Show plan`.

import type { MilestoneState, PlanListItem, PlanPayload } from './ports.js';

const MARK: Record<MilestoneState, string> = {
  unstarted: '[ ]',
  inProgress: '[~]',
  passed: '[x]',
  needsRerun: '[!]',
};

const LABEL: Record<MilestoneState, string> = {
  unstarted: 'not started (can change freely)',
  inProgress: 'in progress (reopen to change)',
  passed: 'passed (reopen to change)',
  needsRerun: 'needs a re-run: something it depends on was reopened',
};

export function listItemDetail(item: PlanListItem): string {
  const rerun = item.needsRerun > 0 ? `, ${item.needsRerun} to re-run` : '';
  return `version ${item.version}, ${item.passed} of ${item.milestones} passed${rerun}`;
}

export function planMarkdown(ticketId: string, plan: PlanPayload): string {
  const lines: string[] = [`# Plan for ${ticketId}`, '', `Version ${plan.version}.`, ''];
  const rerun = plan.milestones.filter((m) => m.state === 'needsRerun');
  if (rerun.length > 0) {
    lines.push(`**${rerun.length} milestone(s) need a re-run:** ${rerun.map((m) => m.name).join(', ')}`, '');
  }
  lines.push('## Milestones', '');
  for (const m of plan.milestones) {
    const repo = m.repo ? ` (${m.repo})` : '';
    lines.push(`- ${MARK[m.state]} **${m.name}**${repo}: ${LABEL[m.state]}`);
    lines.push(`  - passes when: ${m.breakpoint}`);
    if (m.deps.length > 0) lines.push(`  - after: ${m.deps.join(', ')}`);
  }
  lines.push('', '## Versions and reasons', '');
  for (const h of [...plan.history].reverse()) {
    lines.push(`- v${h.version}: ${h.reason} (${h.change})`);
  }
  return lines.join('\n') + '\n';
}
