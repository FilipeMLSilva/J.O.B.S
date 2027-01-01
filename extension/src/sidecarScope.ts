// The ticket travels with a request to the sidecar and comes back with every model call it leads to. The sidecar asks for a model on its own
// call, outside the async context of the work that asked it, so that spend was counted for no ticket: the per-ticket credit cap did not see it, Stop on
// one item did not stop it, and the token report listed it under none. One key of `params`; jobs-bridge/src/bridge.rs keeps it from every handler.
import { runKindInScope, withRunKind, type RunKind } from './control/itemStops.js';
import { forTicket, ticketInScope } from './projects/projects.js';

const KEY = '_scope';
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `params` with the ticket and the kind of work the caller runs for; unchanged when there is neither. */
export function withScope(params: unknown): unknown {
  const ticket = ticketInScope();
  const kind = runKindInScope();
  if ((!ticket && !kind) || !isObject(params)) return params;
  return { ...params, [KEY]: { ...(ticket ? { ticket } : {}), ...(kind ? { kind } : {}) } };
}

/** Answers a model call the sidecar asks for, as work of the ticket it names (`fn` gets the params without the scope). */
export function inScopeOf<T>(params: unknown, fn: (params: unknown) => T): T {
  if (!isObject(params) || !(KEY in params)) return fn(params);
  const { [KEY]: scope, ...rest } = params;
  const s = isObject(scope) ? scope : {};
  const kind = s.kind === 'dev' || s.kind === 'review' ? (s.kind as RunKind) : undefined;
  const run = (): T => (kind ? withRunKind(kind, () => fn(rest)) : fn(rest));
  return forTicket(typeof s.ticket === 'string' ? s.ticket : undefined, run);
}
