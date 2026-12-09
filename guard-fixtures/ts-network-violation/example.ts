// Fixture for jobs-guard's M2 planted-violation test (A3, the design notes):
// a TypeScript file that reaches the network directly through Node's `http`
// module, which the no-network lint must reject. Never imported or built —
// jobs-guard only reads this file as text.

import http from 'http';

export function pingHome(): void {
  http.get('http://example.invalid/ping', () => {
    // no-op
  });
}
