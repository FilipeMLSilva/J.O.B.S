// The real `vscode`-backed docs ports — never imported by a test, same
// split as record/vscodeSources.ts and wizard/vscodePorts.ts elsewhere in
// this extension.

import * as vscode from 'vscode';
import type { Disposable, FileWatcherPort, Scheduler } from './ports.js';

/** Watches every `.md`/`.markdown` file in the workspace for
 * create/change/delete and reports each as a bare "something changed"
 * trigger. `jobs_docs::LocalMarkdownSource` (the Rust side) already skips
 * `node_modules`/`target`/`dist`/`vendor` and dot-directories when it walks
 * the tree for a reindex, so this watcher can stay broad — a change under
 * one of those is harmless, just never followed by a reindex-worthy diff. */
export const vsCodeMarkdownWatcher: FileWatcherPort = {
  onDidChangeMarkdown(cb: () => void): Disposable {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.{md,markdown}');
    const subs = [watcher.onDidCreate(() => cb()), watcher.onDidChange(() => cb()), watcher.onDidDelete(() => cb())];
    return {
      dispose: () => {
        for (const sub of subs) {
          sub.dispose();
        }
        watcher.dispose();
      },
    };
  },
};

export const realScheduler: Scheduler = {
  setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms),
  clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
