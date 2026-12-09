// Tells when ONE file changes (`mcp.json` in J.O.B.S storage), without `vscode` and without polling. A directory watch, filtered
// to the file's name: it survives the file being replaced (an editor's save is often delete + create).

import * as fs from 'node:fs';

export interface WatchDeps {
  watch?: (dir: string, listener: (event: string, filename: string | Buffer | null) => void) => { close(): void };
  realpath?: (dir: string) => string;
  log?: (line: string) => void;
}

/** Calls `onChange` when `<dir>/<name>` is created, changed or removed (a burst gives several calls; coalesce them). Never throws. */
export function watchFileChange(dir: string, name: string, onChange: () => void, deps: WatchDeps = {}): { dispose(): void } {
  const watch = deps.watch ?? ((d, l) => fs.watch(d, { persistent: false }, l));
  try {
    // libuv asserts (and kills the process) on Windows when the watched path is spelled in 8.3 short form: watch the real path.
    const real = (deps.realpath ?? fs.realpathSync.native)(dir);
    const w = watch(real, (_event, filename) => {
      // Some platforms give no file name: treat that as "maybe ours".
      if (filename === null || filename === undefined || String(filename).toLowerCase() === name.toLowerCase()) onChange();
    });
    return { dispose: () => w.close() };
  } catch (err) {
    deps.log?.(`[jobs-reload] cannot watch ${name}: ${err instanceof Error ? err.message : String(err)}`);
    return { dispose: () => undefined };
  }
}
