// The ONE funnel every non-test Jira write goes through. A site that holds a `JiraPort` asks for its writer, `jiraWrites(port)`, and
// writes through that; nothing outside this file (and the client itself) calls a write method on the port. `jira/writeSites.test.ts` fails when one does.
//
// The funnel is deliberately thin and BEHAVIOUR-PRESERVING: each method hands its arguments, unchanged, to the port's own method, so the provenance
// marker (`JiraWrite.runId`), the client's error handling and every caller's own consent step stay exactly where they were. It adds no prompt and no
// card. `JiraPoWriter` (po/actions/jiraWriter.ts) keeps its approval log and write-time re-check and sits on top of this funnel.
//
// A method the port treats as optional (a host without the agile API has no `moveToSprint`) is optional here too: present only when the port has it,
// looked up at the moment `jiraWrites(port)` is called, so call it inline at the write.
// `vscode`-free.

import type { JiraPort } from './types.js';

export interface JiraWriter {
  transition: JiraPort['transition'];
  assign: JiraPort['assign'];
  unassign: JiraPort['unassign'];
  comment: JiraPort['comment'];
  linkIssues: JiraPort['linkIssues'];
  editIssue: JiraPort['editIssue'];
  create: JiraPort['create'];
  worklog: JiraPort['worklog'];
  moveToSprint?: NonNullable<JiraPort['moveToSprint']>;
  moveToBacklog?: NonNullable<JiraPort['moveToBacklog']>;
  addReaction?: NonNullable<JiraPort['addReaction']>;
  updateFields?: NonNullable<JiraPort['updateFields']>;
  createComponent?: NonNullable<JiraPort['createComponent']>;
  attach?: NonNullable<JiraPort['attach']>;
}

/** The write methods of the Jira port: the set `jira/writeSites.test.ts` polices. */
export const JIRA_WRITE_METHODS = ['transition', 'assign', 'unassign', 'comment', 'linkIssues', 'editIssue', 'create', 'worklog', 'moveToSprint', 'moveToBacklog', 'addReaction', 'updateFields', 'createComponent', 'attach'] as const;

/**
 * The writer over a port. Accepts a narrower port than the whole `JiraPort` (a caller that holds only `create` and `fields`, say): the writer then
 * carries just the write methods the port has.
 */
export function jiraWrites<P extends Partial<JiraPort>>(port: P): Pick<JiraWriter, keyof P & keyof JiraWriter> {
  const p = port as JiraPort;
  // Rest arguments: exactly what the caller passed reaches the port (a spy sees the same argument list as before the funnel).
  const w: JiraWriter = {
    transition: (...a) => p.transition(...a),
    assign: (...a) => p.assign(...a),
    unassign: (...a) => p.unassign(...a),
    comment: (...a) => p.comment(...a),
    linkIssues: (...a) => p.linkIssues(...a),
    editIssue: (...a) => p.editIssue(...a),
    create: (...a) => p.create(...a),
    worklog: (...a) => p.worklog(...a),
  };
  if (p.moveToSprint) w.moveToSprint = (...a) => p.moveToSprint!(...a);
  if (p.moveToBacklog) w.moveToBacklog = (...a) => p.moveToBacklog!(...a);
  if (p.addReaction) w.addReaction = (...a) => p.addReaction!(...a);
  if (p.updateFields) w.updateFields = (...a) => p.updateFields!(...a);
  if (p.createComponent) w.createComponent = (...a) => p.createComponent!(...a);
  if (p.attach) w.attach = (...a) => p.attach!(...a);
  return w as Pick<JiraWriter, keyof P & keyof JiraWriter>;
}
