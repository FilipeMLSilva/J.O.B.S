// Deterministic fakes for research/*, used by *.test.ts.

import type { ResearchUi } from './ports.js';

/** A UI that records everything, in order, into a shared event log. */
export class FakeResearchUi implements ResearchUi {
  readonly shown: string[] = [];
  readonly messages: { level: 'info' | 'warn' | 'error'; text: string }[] = [];
  readonly costs: string[] = [];

  constructor(
    private readonly events: string[],
    private readonly answers: { text?: string; confirm?: boolean } = {},
  ) {}

  async askText(): Promise<string | undefined> {
    return this.answers.text;
  }

  async confirmCost(summary: string): Promise<boolean> {
    this.events.push('confirmCost');
    this.costs.push(summary);
    return this.answers.confirm ?? false;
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
}
