// Pure rendering of the fleet view and the drift check as markdown.

import type { DriftPayload, FleetPayload, RepoState } from './ports.js';

const STATE: Record<RepoState, string> = {
  done: 'done',
  active: 'in progress',
  needsRerun: 'needs a re-run',
  blocked: 'blocked',
  waiting: 'ready to start',
};

export function fleetMarkdown(fleet: FleetPayload, drift: DriftPayload | undefined, driftNote?: string): string {
  const lines: string[] = [`# Fleet for ${fleet.ticketId}`, '', `Plan version ${fleet.version}.`, ''];
  lines.push('| Repo | State | Milestones passed | Waiting on |', '| --- | --- | --- | --- |');
  for (const r of fleet.repos) {
    const waiting = r.blockedOn.length > 0 ? r.blockedOn.join(', ') : '-';
    lines.push(`| ${r.repo} | ${STATE[r.state]} | ${r.passed} of ${r.total} | ${waiting} |`);
  }
  lines.push('', '## Dependency drift', '');
  if (drift === undefined) {
    lines.push(driftNote ?? 'Not checked.');
  } else if (drift.drift.length === 0) {
    lines.push(`No drift across ${drift.checked.length} repo(s).`);
  } else {
    for (const d of drift.drift) {
      const versions = d.versions.map((v) => `${v.repo} ${v.version}`).join('; ');
      lines.push(`- **${d.package}** (${d.kind}): ${versions}`);
    }
  }
  return lines.join('\n') + '\n';
}
