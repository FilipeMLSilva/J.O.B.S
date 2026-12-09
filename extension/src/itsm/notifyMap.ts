// How an ITSM change becomes the usual notification (itsm/diff.ts `ItsmChange` in, notify/service.ts `RaiseInput` out). No new notify type: the ITSM
// kinds reuse the existing ones. B2b: an SLA turning red is raised with the needs_you tone and the status type, which the toast groups (notify/types.ts
// `toneGroupOf`) read as Needs you, so it toasts; any other SLA change (to yellow, to grey, paused) is an update that waits in the tray.
// Pure: panel.ts passes the result to the NotifyService.

import type { RaiseInput } from '../notify/service.js';
import type { ExecMode } from '../wizard/types.js';
import type { ItsmChange } from './diff.js';

export const ITSM_NOTIFY: Readonly<Record<ItsmChange['kind'], 'new_comment' | 'assigned' | 'status_changed' | 'ticket_added' | 'closed'>> = {
  comment: 'new_comment',
  'work-note': 'new_comment',
  assigned: 'assigned',
  state: 'status_changed',
  sla: 'status_changed',
  new: 'ticket_added',
  left: 'closed',
  triage: 'status_changed',
  jira: 'status_changed',
  progress: 'status_changed',
  report: 'status_changed',
};

/**
 * `mode` is the mode the person is in when the change is read. ITSM shows in Dev AND in PO, but a notification belongs to one mode and the other
 * mode's entries are held (notify/service.ts), so an ITSM change read while in PO carries `po`: without it PO would hold every ITSM toast.
 */
export function itsmNotification(c: ItsmChange, mode?: ExecMode): RaiseInput {
  return {
    ...(mode === 'po' ? { mode: 'po' as const } : {}),
    type: ITSM_NOTIFY[c.kind],
    text: c.text,
    item: c.number,
    title: c.title,
    tone: c.tone,
    target: { command: 'jobs.cockpit.select', args: { id: `itsm:${c.number}` }, kind: 'ticket', item: c.number },
  };
}
