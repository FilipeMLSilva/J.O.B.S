// The real `vscode`-backed capture ports — never imported by a test, same
// split as wizard/vscodePorts.ts and vscodeLmModelProvider.ts elsewhere in
// this extension. Every access here is defensive: an absent/inactive git
// extension, or a VS Code build too old for shell-integration events,
// degrades to "no events from this source" rather than throwing during
// activation.

import * as vscode from 'vscode';
import type { Disposable, FileEventPort, GitEventPort, TerminalEventPort } from './ports.js';

export const vsCodeFileEvents: FileEventPort = {
  onDidOpenTextDocument(cb: (filePath: string) => void): Disposable {
    return vscode.workspace.onDidOpenTextDocument((doc) => {
      if (doc.uri.scheme === 'file') {
        cb(doc.uri.fsPath);
      }
    });
  },
  onDidSaveTextDocument(cb: (filePath: string) => void): Disposable {
    return vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === 'file') {
        cb(doc.uri.fsPath);
      }
    });
  },
};

// The built-in `vscode.git` extension ships no `@types` package for its own
// API — VS Code's convention is that consumers copy in a `.d.ts` by hand.
// This declares only the minimal shape this module actually reads, rather
// than pulling that file in, so a shape VS Code changes upstream fails soft
// here (an absent field just means no event) instead of a hard type error.
interface MinimalGitRepositoryState {
  readonly HEAD?: { readonly name?: string; readonly commit?: string };
  readonly onDidChange: vscode.Event<void>;
}
interface MinimalGitRepository {
  readonly state: MinimalGitRepositoryState;
}
interface MinimalGitApi {
  readonly repositories: MinimalGitRepository[];
  readonly onDidOpenRepository: vscode.Event<MinimalGitRepository>;
}

function getGitApi(): MinimalGitApi | undefined {
  const ext = vscode.extensions.getExtension<{ getAPI(version: 1): MinimalGitApi }>('vscode.git');
  if (!ext?.isActive) {
    return undefined;
  }
  try {
    return ext.exports.getAPI(1);
  } catch {
    return undefined;
  }
}

/** Watches every repository (present and future) for a change in `HEAD`,
 * reporting only the field this port asks for, and only when it actually
 * changed since the last time this callback ran. */
function watchHead(
  api: MinimalGitApi,
  pick: (state: MinimalGitRepositoryState) => string | undefined,
  cb: (value: string) => void,
): Disposable {
  const seen = new WeakMap<MinimalGitRepository, string | undefined>();
  const watchOne = (repo: MinimalGitRepository): Disposable =>
    repo.state.onDidChange(() => {
      const value = pick(repo.state);
      if (value !== undefined && seen.get(repo) !== value) {
        seen.set(repo, value);
        cb(value);
      }
    });
  const subs = api.repositories.map(watchOne);
  const openSub = api.onDidOpenRepository((repo) => subs.push(watchOne(repo)));
  return {
    dispose: () => {
      subs.forEach((s) => s.dispose());
      openSub.dispose();
    },
  };
}

export const vsCodeGitEvents: GitEventPort = {
  onDidChangeBranch(cb: (branch: string) => void): Disposable {
    const api = getGitApi();
    if (!api) {
      return { dispose() {} };
    }
    return watchHead(api, (state) => state.HEAD?.name, cb);
  },
  onDidCommit(cb: (hash: string) => void): Disposable {
    const api = getGitApi();
    if (!api) {
      return { dispose() {} };
    }
    return watchHead(api, (state) => state.HEAD?.commit, cb);
  },
};

function terminalId(terminal: vscode.Terminal): string {
  return terminal.name;
}

export const vsCodeTerminalEvents: TerminalEventPort = {
  onDidStartTerminal(cb: (terminalId: string, hasShellIntegration: boolean) => void): Disposable {
    const disposables: Disposable[] = [];
    // Terminals already open when capture starts: report their current
    // shell-integration state once so none of them is silently unaccounted
    // for.
    for (const terminal of vscode.window.terminals) {
      cb(terminalId(terminal), terminal.shellIntegration !== undefined);
    }
    disposables.push(
      vscode.window.onDidOpenTerminal((terminal) => {
        cb(terminalId(terminal), terminal.shellIntegration !== undefined);
      }),
    );
    // Shell integration can activate slightly *after* a terminal opens (the
    // shell's own init script announces it), so a terminal reported as
    // not-observable at open time can still become observable — this event
    // corrects that rather than leaving it stuck as "not observable" for
    // its whole lifetime.
    disposables.push(
      vscode.window.onDidChangeTerminalShellIntegration((e) => cb(terminalId(e.terminal), true)),
    );
    return { dispose: () => disposables.forEach((d) => d.dispose()) };
  },
  onDidRunCommand(cb: (terminalId: string, commandLine: string) => void): Disposable {
    return vscode.window.onDidEndTerminalShellExecution((e) => {
      cb(terminalId(e.terminal), e.execution.commandLine.value);
    });
  },
};
