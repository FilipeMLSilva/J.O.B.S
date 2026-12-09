// Deterministic fakes for standup/*, used by *.test.ts.

import type { ApprovedWorklog, PeriodKind, StandupUi, WorklogWriter } from './ports.js';

export class FakeStandupUi implements StandupUi {
  readonly shown: string[] = [];
  readonly messages: { level: 'info' | 'warn' | 'error' | 'approval'; text: string }[] = [];

  constructor(private readonly period: PeriodKind | null = 'today') {}

  async pickPeriod(): Promise<PeriodKind | undefined> {
    return this.period ?? undefined;
  }

  showMarkdown(markdown: string): void {
    this.shown.push(markdown);
  }

  info(text: string): void {
    this.messages.push({ level: 'info', text });
  }

  warn(text: string): void {
    this.messages.push({ level: 'warn', text });
  }

  error(text: string): void {
    this.messages.push({ level: 'error', text });
  }

  approvalWaiting(): void {
    this.messages.push({ level: 'approval', text: 'approval waiting' });
  }
}

export class RecordingWorklogWriter implements WorklogWriter {
  readonly posts: ApprovedWorklog[] = [];

  constructor(private readonly fail = false) {}

  async write(entry: ApprovedWorklog): Promise<void> {
    if (this.fail) throw new Error('mcp: boom');
    this.posts.push(entry);
  }
}
