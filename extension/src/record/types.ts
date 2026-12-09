// The wire shape of one recorded event, mirrored field-for-field against the
// Rust side's `jobs_record::{Event, EventKind, Source}`
// (jobs-record/src/event.rs) so `record/event` params need no translation
// layer. A change to either side needs a matching change on the other, same
// manual-sync discipline as protocol.ts's PROTOCOL_VERSION constant
// (the design notes, milestone B3).

export type EventSource = 'file' | 'git' | 'terminal' | 'chat' | 'session';

export type EventKind =
  | 'file_open'
  | 'file_save'
  | 'git_branch'
  | 'git_commit'
  | 'terminal_command'
  | 'terminal_not_observable'
  | 'chat_prompt'
  | 'pause'
  | 'resume';

export interface RecordEvent {
  source: EventSource;
  kind: EventKind;
  summary: string;
  at: number;
  detail?: string;
}
