// A guard around the sidecar's `request` (the design notes, F6). `SidecarManager` is Agent X's file and is left alone: this wraps
// an instance with a Proxy, so nothing else changes and every other member (start, dispose, onSidecarRequest...) is the manager's own.
//

import { resilience, type ResilienceSink } from './report.js';
import { backoffMs } from './retry.js';
import { tunable } from './tunables.js';

export interface GuardableSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
  onUnexpectedExit(listener: () => void): void;
  onStateChanged(listener: (state: 'starting' | 'ready' | 'restarting' | 'stopped') => void): void;
  killForTest?(signal?: NodeJS.Signals): void;
  dispose(): void;
}

/** Asking again does no harm: reads, and questions to the model. */
const RE_ASKABLE = /^(ping|control\/status|mode\/get|decision\/list|inbox\/|trace\/|budget\/status|health\/|briefing\/|plan\/(get|list)|record\/(stats|episodes)|route\/|standup\/(propose|summary)|po\/\w*(List|Snapshot)|learn\/(list|status)|wizard\/probePrompt|devagent\/(propose|validate)|models\/ask|viewers\/ask|review\/draft|docs\/(search|status)|research\/|expose\/(status|mechanism|repos|liveInfo|modelHint|prompt|editsReport)|tunables\/list|incident\/)/;
/** Answered at once by a healthy sidecar, so silence means it is hung. */
const SHORT = /^(ping|control\/|mode\/|decision\/(list|init)|budget\/|trace\/list|plan\/(get|list)|record\/(stats|init)|health\/|briefing\/|inbox\/|tunables\/|expose\/(status|liveInfo|modelHint|mechanism|repos))/;

export const isReAskable = (method: string): boolean => RE_ASKABLE.test(method);
export const isShortRequest = (method: string): boolean => SHORT.test(method);

/** The messages of a request that died because the sidecar did. */
export function isSidecarGone(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  return /sidecar exited|JsonRpcConnection is closed|lost the owning window|no active connection|did not answer within/i.test(m);
}

export interface GuardDeps {
  sink?: ResilienceSink;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function guardSidecar<T extends GuardableSidecar>(manager: T, deps: GuardDeps = {}): T {
  const sink = (): ResilienceSink => deps.sink ?? resilience;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const exits: number[] = [];
  // close-out: the sidecar answers one request at a time, so a short request sent while a long one is running waits
  // behind it. Its silence then means "queued", not "hung". Before this, confirming Expose (expose/export, a long request) left
  // the cockpit's 30 s polls unanswered and the guard killed the sidecar in the middle of the export (real-window E02).
  // The start times of the long requests in flight, so a short one can tell whether it is queued behind one.
  const longInFlight = new Map<number, number>();
  let longSeq = 0;
  const queuedBehindLong = (sentAt: number): boolean => [...longInFlight.values()].some((t) => t <= sentAt);
  let restartPending = false;
  let looped = false;

  manager.onUnexpectedExit(() => {
    const t = now();
    exits.push(t);
    while (exits.length > 0 && t - exits[0]! > tunable('sidecar.crashLoop.windowMs')) exits.shift();
    restartPending = true;
    if (exits.length >= tunable('sidecar.crashLoop.max') && !looped) {
      looped = true;
      sink().report({ kind: 'sidecar_crash_loop', outcome: 'gave-up', attempts: exits.length, via: 'none', stage: 'exit' });
      manager.dispose(); // stop restarting
    }
  });
  manager.onStateChanged((state) => {
    if (state === 'ready' && restartPending && !looped) {
      restartPending = false;
      sink().report({ kind: 'sidecar_restart', outcome: 'recovered', attempts: 1 + exits.length, via: 'restart', stage: 'exit' });
    }
  });

  const guarded = async function request<R = unknown>(method: string, params: unknown): Promise<R> {
    const repeats = isReAskable(method) ? tunable('retry.sidecar.repeats') : 0;
    let tried = 0;
    for (;;) {
      tried++;
      if (looped) throw new Error(`The J.O.B.S helper program kept stopping (${tunable('sidecar.crashLoop.max')} times in ${Math.round(tunable('sidecar.crashLoop.windowMs') / 1000)} s), so it was not restarted again. Next step: reload the window; if it keeps happening, send the maintainers the newest report in the incident-reports folder.`);
      const long = isShortRequest(method) ? undefined : ++longSeq;
      if (long !== undefined) longInFlight.set(long, now());
      try {
        return await withLimit(manager, method, params, () => sink().report({ kind: 'sidecar_restart', outcome: 'fell-back', attempts: tried, via: 'restart', stage: 'heartbeat', sample: 'no answer from a short request' }), queuedBehindLong, now);
      } catch (err) {
        if (!isSidecarGone(err)) throw err;
        if (tried <= repeats) {
          await sleep(backoffMs(2, tunable('retry.baseMs'), tunable('retry.capMs')));
          continue; // the manager's request waits for the restarted sidecar
        }
        const text = err instanceof Error ? err.message : String(err);
        sink().report({ kind: 'sidecar_request_retry', outcome: 'gave-up', attempts: tried, via: tried > 1 ? 'retry' : 'none', stage: 'request', sample: text });
        throw new Error(`${text}. The J.O.B.S helper program stopped while it was working on '${method}'. ${repeats === 0 ? 'This request is not repeated automatically, because it changes state. ' : ''}Next step: run it again; what was already done is saved on disk and a run resumes from it.`);
      } finally {
        if (long !== undefined) longInFlight.delete(long);
      }
    }
  };
  // A repeat that worked is reported by the wrapper below, once.
  const withReport = async function request<R = unknown>(method: string, params: unknown): Promise<R> {
    const out = await guarded<R>(method, params);
    return out;
  };

  const guardedRequest = async <R>(method: string, params: unknown): Promise<R> => {
    const before = exits.length;
    const result = await withReport<R>(method, params);
    if (exits.length > before && isReAskable(method)) {
      sink().report({ kind: 'sidecar_request_retry', outcome: 'recovered', attempts: 2, via: 'retry', stage: 'request' });
    }
    return result;
  };
  // A module that WRAPS `sidecar.request` (the learn observer does) assigns it on the proxy. Without a `set` trap the assignment
  // landed on the raw manager, which `withLimit` calls: the wrapper then called the proxy's request, which called the manager's
  // request, which was the wrapper... a stack overflow on every request (found by the real-window E2E). The wrapper is kept on
  // the proxy side, over the guarded request, and the manager's own `request` is never replaced.
  let override: GuardableSidecar['request'] | undefined;
  return new Proxy(manager, {
    get(target, prop, receiver) {
      if (prop === 'request') return override ?? guardedRequest;
      const v = Reflect.get(target, prop, receiver) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
    set(target, prop, value, receiver) {
      if (prop === 'request' && typeof value === 'function') {
        override = value as GuardableSidecar['request'];
        return true;
      }
      return Reflect.set(target, prop, value, receiver);
    },
  });
}

/** One request, with the hang limit for the short ones. A hung sidecar is killed so the manager restarts it. A short request
 * queued behind a long one that is still running is not hung: its clock starts again (long requests have no limit). */
async function withLimit<R>(manager: GuardableSidecar, method: string, params: unknown, onKilled: () => void, queuedBehindLong: (sentAt: number) => boolean, now: () => number): Promise<R> {
  if (!isShortRequest(method)) return manager.request<R>(method, params);
  const ms = tunable('timeout.sidecar.requestMs');
  const sentAt = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<never>((_, reject) => {
    const arm = (): void => {
      timer = setTimeout(() => {
        if (queuedBehindLong(sentAt)) return arm();
        manager.killForTest?.('SIGKILL'); // the only public way to stop a process that is alive and silent
        onKilled();
        reject(new Error(`the J.O.B.S helper program did not answer within ${Math.round(ms / 1000)} s (tunable timeout.sidecar.requestMs) and was restarted`));
      }, ms);
    };
    arm();
  });
  try {
    return await Promise.race([manager.request<R>(method, params), hung]);
  } finally {
    clearTimeout(timer);
  }
}
