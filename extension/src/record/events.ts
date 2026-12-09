// Pure event-shape builders, one per capture source (the design notes,
// milestone B3). Terminal commands and chat prompts are masked here, at the
// point the event is built, so nothing downstream (capture.ts, the sink) can
// forget to do it.

import { maskSecrets } from './masking.js';
import type { RecordEvent } from './types.js';

export function fileEvent(kind: 'file_open' | 'file_save', filePath: string, at: number): RecordEvent {
  return { source: 'file', kind, summary: filePath, at };
}

export function gitBranchEvent(branch: string, at: number): RecordEvent {
  return { source: 'git', kind: 'git_branch', summary: branch, at };
}

export function gitCommitEvent(hash: string, at: number): RecordEvent {
  return { source: 'git', kind: 'git_commit', summary: hash, at };
}

export function terminalCommandEvent(commandLine: string, at: number): RecordEvent {
  return { source: 'terminal', kind: 'terminal_command', summary: maskSecrets(commandLine), at };
}

/** Kink #16: a terminal without shell-integration support is recorded as
 * "not observable" — an explicit, honest fact — rather than left silent and
 * later misread as idle time. */
export function terminalNotObservableEvent(terminalId: string, at: number): RecordEvent {
  return { source: 'terminal', kind: 'terminal_not_observable', summary: terminalId, at };
}

/** Kink #15: only a prompt actually sent to `@vision` reaches this — an
 * extension cannot read Copilot Chat's other participants at all, so there
 * is no broader "chat capture" to narrow down from. */
export function chatPromptEvent(prompt: string, at: number): RecordEvent {
  return { source: 'chat', kind: 'chat_prompt', summary: maskSecrets(prompt), at };
}

/** "pause = marked gap, never an idle day" — the explicit control signal
 * `jobs_record::segment` uses to tell a deliberate pause from ordinary idle
 * silence. */
export function pauseEvent(at: number): RecordEvent {
  return { source: 'session', kind: 'pause', summary: 'paused', at };
}

export function resumeEvent(at: number): RecordEvent {
  return { source: 'session', kind: 'resume', summary: 'resumed', at };
}
