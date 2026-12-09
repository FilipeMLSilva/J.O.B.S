// Deterministic fakes for incident/ports.ts, used by engine.test.ts. Same
// style as decide/fakePorts.ts — no real process, timer, or vscode API
// touched.

import type { FileOpener, FileRevealer, IncidentNotifier } from './ports.js';

export class FakeFileRevealer implements FileRevealer {
  readonly calls: string[] = [];

  async reveal(path: string): Promise<void> {
    this.calls.push(path);
  }
}

export class FakeFileOpener implements FileOpener {
  readonly calls: string[] = [];

  async open(path: string): Promise<void> {
    this.calls.push(path);
  }
}

export class FakeIncidentNotifier implements IncidentNotifier {
  readonly calls: string[] = [];

  constructor(private readonly response: 'open' | 'reveal' | undefined = undefined) {}

  async notifyReportReady(reportPath: string): Promise<'open' | 'reveal' | undefined> {
    this.calls.push(reportPath);
    return this.response;
  }
}
