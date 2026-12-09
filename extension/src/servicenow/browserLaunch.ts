// The real `BrowserLauncher`: starts the browser with two extra pipes (fd 3 to it, fd 4 from it) for --remote-debugging-pipe. Its own
// output is ignored. The only place J.O.B.S starts a browser; never imported by a test.

import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { BrowserLauncher, BrowserPipes } from './browserLogin.js';

export const nodeBrowserLauncher: BrowserLauncher = {
  launch(executable: string, args: string[]): BrowserPipes {
    const child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    const toBrowser = child.stdio[3] as Writable;
    const fromBrowser = child.stdio[4] as Readable;
    const exit: (() => void)[] = [];
    let exited = false;
    const done = (): void => {
      if (exited) return;
      exited = true;
      for (const l of exit) l();
    };
    child.on('exit', done);
    child.on('error', done);
    toBrowser.on('error', () => undefined);
    return {
      write: (chunk) => {
        if (!exited) toBrowser.write(chunk);
      },
      onData: (l) => void fromBrowser.on('data', (d: Buffer) => l(d.toString('utf8'))),
      onExit: (l) => void exit.push(l),
      kill: () => {
        if (!exited) child.kill();
      },
    };
  },
};
