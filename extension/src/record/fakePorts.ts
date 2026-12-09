// Fakes for record/*'s injectable ports (ports.ts) — the "fake VS Code
// event sources" milestone B3/M2 asks for, so capture.ts's own logic can be
// unit tested without an extension host.

import type { Disposable, FileEventPort, GitEventPort, TerminalEventPort } from './ports.js';
import type { RecordSink } from './sink.js';
import type { RecordEvent } from './types.js';

type Listener<Args extends unknown[]> = (...args: Args) => void;

class FakeEmitter<Args extends unknown[]> {
  private listeners: Listener<Args>[] = [];

  on(listener: Listener<Args>): Disposable {
    this.listeners.push(listener);
    return {
      dispose: () => {
        this.listeners = this.listeners.filter((l) => l !== listener);
      },
    };
  }

  fire(...args: Args): void {
    for (const listener of [...this.listeners]) {
      listener(...args);
    }
  }
}

export class FakeFileEvents implements FileEventPort {
  readonly opens = new FakeEmitter<[string]>();
  readonly saves = new FakeEmitter<[string]>();

  onDidOpenTextDocument(cb: (filePath: string) => void): Disposable {
    return this.opens.on(cb);
  }

  onDidSaveTextDocument(cb: (filePath: string) => void): Disposable {
    return this.saves.on(cb);
  }
}

export class FakeGitEvents implements GitEventPort {
  readonly branchChanges = new FakeEmitter<[string]>();
  readonly commits = new FakeEmitter<[string]>();

  onDidChangeBranch(cb: (branch: string) => void): Disposable {
    return this.branchChanges.on(cb);
  }

  onDidCommit(cb: (hash: string) => void): Disposable {
    return this.commits.on(cb);
  }
}

export class FakeTerminalEvents implements TerminalEventPort {
  readonly starts = new FakeEmitter<[string, boolean]>();
  readonly commands = new FakeEmitter<[string, string]>();

  onDidStartTerminal(cb: (terminalId: string, hasShellIntegration: boolean) => void): Disposable {
    return this.starts.on(cb);
  }

  onDidRunCommand(cb: (terminalId: string, commandLine: string) => void): Disposable {
    return this.commands.on(cb);
  }
}

export class FakeRecordSink implements RecordSink {
  readonly initCalls: string[] = [];
  readonly sent: RecordEvent[] = [];

  async init(storagePath: string): Promise<void> {
    this.initCalls.push(storagePath);
  }

  async send(event: RecordEvent): Promise<void> {
    this.sent.push(event);
  }
}
