// The services J.O.B.S signs in to through the
// company SSO (ServiceNow, the developer portal). Once the person signs in to one, the SSO cookie holds for the others: each other service that has no
// session yet is then signed in quietly (its tab stays in the background, nothing is asked), and only a service whose quiet try did not work asks the
// person, the next time it is needed. vscode-free.

export type QuietSignIn = () => Promise<void>;

const siblings = new Map<string, QuietSignIn>();
let running = false;

/** A service's quiet sign-in, run after another service signed in. It does nothing when the service already has a session. */
export function registerSsoSibling(service: string, quiet: QuietSignIn): { dispose(): void } {
  siblings.set(service, quiet);
  return { dispose: () => void (siblings.get(service) === quiet && siblings.delete(service)) };
}

/**
 * `service` just signed in through the SSO: the other services' quiet sign-ins, one after the other. A quiet sign-in that itself succeeds does not start
 * another round. Never throws.
 */
export async function ssoSignedIn(service: string): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (const [name, quiet] of [...siblings]) {
      if (name === service) continue;
      await quiet().catch(() => undefined);
    }
  } finally {
    running = false;
  }
}
