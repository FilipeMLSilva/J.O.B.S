// Shared fixtures for the ITSM tests: the in-memory ServiceNow filled with `task` / `task_sla` rows in the shape the Table API gives them with
// display_value=all (the field patch holds no captured task shapes, only scripts), and a real client over it.

import { createSnowClient } from '../servicenow/factory.js';
import { FakeSnow, type FakeSnowSetup } from '../servicenow/fakeSnow.js';

export const ME = 'a1'.repeat(16);
export const BOB = 'b2'.repeat(16);
export const MY_GROUP = 'c3'.repeat(16);
export const OTHER_GROUP = 'd4'.repeat(16);

const f = (value: string, display?: string) => ({ value, display: display ?? value });

/** One `task` row as the Table API gives it with display_value=all (the shapes FakeSnow renders). */
export function taskRow(o: { id: string; number: string; cls: string; clsLabel: string; desc: string; state: [string, string]; assignee?: [string, string]; group?: [string, string]; openedBy?: string; watch?: string; active?: string; hold?: string; mod?: number; updated?: string }) {
  return {
    sys_id: o.id,
    number: o.number,
    sys_class_name: f(o.cls, o.clsLabel),
    short_description: o.desc,
    state: f(o.state[0], o.state[1]),
    ...(o.assignee ? { assigned_to: f(o.assignee[0], o.assignee[1]) } : {}),
    ...(o.group ? { assignment_group: f(o.group[0], o.group[1]) } : {}),
    ...(o.openedBy ? { opened_by: f(o.openedBy) } : {}),
    watch_list: o.watch ?? '',
    ...(o.hold ? { hold_reason: f('1', o.hold) } : {}),
    active: o.active ?? 'true',
    sys_mod_count: String(o.mod ?? 1),
    sys_updated_on: o.updated ?? '2026-11-16 09:00:00',
  };
}

export const sid = (n: number): string => n.toString(16).padStart(32, 'e');

export function itsmTables(): NonNullable<FakeSnowSetup['tables']> {
  return {
    sys_user: [
      { sys_id: ME, user_name: 'alice', name: 'Alice Example' },
      { sys_id: BOB, user_name: 'bob', name: 'Bob Other' },
    ],
    sys_user_group: [
      { sys_id: MY_GROUP, name: 'Payments' },
      { sys_id: OTHER_GROUP, name: 'Network' },
    ],
    sys_user_grmember: [{ sys_id: sid(900), user: ME, group: f(MY_GROUP, 'Payments') }],
    task: [
      taskRow({ id: sid(1), number: 'INC0000001', cls: 'incident', clsLabel: 'Incident', desc: 'assigned to me', state: ['2', 'In Progress'], assignee: [ME, 'Alice Example'], group: [MY_GROUP, 'Payments'] }),
      taskRow({ id: sid(2), number: 'INC0000002', cls: 'incident', clsLabel: 'Incident', desc: 'in my group, nobody on it', state: ['1', 'New'], group: [MY_GROUP, 'Payments'] }),
      taskRow({ id: sid(3), number: 'RITM0000003', cls: 'sc_req_item', clsLabel: 'Requested Item', desc: 'I watch it', state: ['2', 'Work in Progress'], assignee: [BOB, 'Bob Other'], group: [OTHER_GROUP, 'Network'], watch: `${BOB},${ME}` }),
      taskRow({ id: sid(4), number: 'CHG0000004', cls: 'change_request', clsLabel: 'Change Request', desc: 'I opened it', state: ['-4', 'Assess'], openedBy: ME, assignee: [BOB, 'Bob Other'], group: [OTHER_GROUP, 'Network'] }),
      taskRow({ id: sid(5), number: 'INC0000005', cls: 'incident', clsLabel: 'Incident', desc: 'nothing to do with me', state: ['2', 'In Progress'], assignee: [BOB, 'Bob Other'], group: [OTHER_GROUP, 'Network'] }),
      taskRow({ id: sid(6), number: 'INC0000006', cls: 'incident', clsLabel: 'Incident', desc: 'mine but closed', state: ['7', 'Closed'], assignee: [ME, 'Alice Example'], active: 'false' }),
    ],
    task_sla: [
      { sys_id: sid(101), task: f(sid(1), 'INC0000001'), sla: f('s1', 'Resolution 4h'), percentage: '82', has_breached: 'false', planned_end_time: f('2026-11-16 15:08:00'), stage: f('in_progress', 'In progress') },
      { sys_id: sid(102), task: f(sid(1), 'INC0000001'), sla: f('s2', 'Response 30m'), percentage: '100', has_breached: 'false', planned_end_time: f('2026-11-16 12:10:00'), end_time: f('2026-11-16 11:52:00'), stage: f('achieved', 'Achieved') },
      { sys_id: sid(103), task: f(sid(2), 'INC0000002'), sla: f('s3', 'Resolution 8h'), percentage: '12', has_breached: 'false', planned_end_time: f('2026-11-16 20:00:00'), stage: f('in_progress', 'In progress') },
    ],
    sys_choice: [
      { sys_id: sid(201), name: 'task', element: 'state', value: '1', label: 'New', language: 'en', inactive: 'false' },
      { sys_id: sid(202), name: 'incident', element: 'state', value: '2', label: 'In Progress', language: 'en', inactive: 'false' },
      { sys_id: sid(203), name: 'incident', element: 'state', value: '6', label: 'Resolved', language: 'en', inactive: 'false' },
      { sys_id: sid(204), name: 'sc_req_item', element: 'state', value: '2', label: 'Work in Progress', language: 'en', inactive: 'false' },
    ],
  };
}

export function makeSnow(setup: FakeSnowSetup = {}, user: string | null = 'alice') {
  const fake = new FakeSnow({ tables: itsmTables(), ...setup });
  const snow = createSnowClient({ env: { JOBS_SERVICENOW_CLIENT_SECRET: 'secret-1' }, url: () => fake.origin, clientId: () => 'client-1', transport: fake, sleep: async () => undefined, ...(user ? { user: () => user } : {}) });
  return { fake, snow };
}

