// The local IPC half of cross-window sidecar sharing (the design notes item 17): a named pipe on Windows, a Unix
// domain socket elsewhere. This is the ONLY file allowed to import `node:net` — jobs-lint's no-network check exempts
// exactly this path, and only for that module. Every call here takes a filesystem/pipe path and never a host or port,
// so nothing in this file can reach a network interface.

import * as net from 'node:net';
import type { Duplex } from 'node:stream';

export type LocalSocket = Duplex;

export interface LocalServer {
  close(): void;
}

/** Connect to the pipe/socket at `socketPath`; resolves undefined when nobody is listening. */
export function connectLocal(socketPath: string): Promise<LocalSocket | undefined> {
  return new Promise((resolve) => {
    const socket = net.connect({ path: socketPath });
    socket.once('connect', () => {
      socket.removeAllListeners('error');
      resolve(socket);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(undefined);
    });
  });
}

/** Listen on `socketPath`. A just-closed predecessor in the same process can still hold a Windows pipe name for a
 * moment, so EADDRINUSE is retried briefly. */
export function listenLocal(
  socketPath: string,
  onConnection: (socket: LocalSocket) => void,
  log: (message: string) => void,
): LocalServer {
  const server = net.createServer(onConnection);
  let attempts = 0;
  let closed = false;
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && attempts++ < 20 && !closed) {
      setTimeout(() => {
        if (!closed) server.listen({ path: socketPath });
      }, 50);
      return;
    }
    log(`relay listen failed: ${err.message}`);
  });
  server.listen({ path: socketPath });
  return {
    close() {
      closed = true;
      server.close();
    },
  };
}
