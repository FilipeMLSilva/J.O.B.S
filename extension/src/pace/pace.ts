// The one place that decides WHEN J.O.B.S may ask a service something: Jira, GitHub, Confluence, ServiceNow and the AI models.
// Three promises, each with a test:
//   - BEFORE the limit: at most so many at once and so many a minute; the allowance a service reports is read from every answer, and work in the background stops at
//     its last tenth, so what is left is the person's;
//   - AT the limit: nobody asks again before the service's own time, in any window of this PC; then one goes first, and the others follow when it came through;
//   - work in the background (a flow, Flow mode, a development run) WAITS and goes on by itself. It does not fail, and it uses up no try. A person who clicked is
//     told at once instead, with the time.
// Free of `vscode`.

import { AsyncLocalStorage } from 'node:async_hooks';
import { RateLimitError } from '../inbox/feedTypes.js';

export type Service = 'jira' | 'github' | 'confluence' | 'servicenow' | 'ai';
export const SERVICE_NAME: Readonly<Record<Service, string>> = { jira: 'Jira', github: 'GitHub', confluence: 'Confluence', servicenow: 'ServiceNow', ai: 'Copilot' };

export interface Rules {
  atOnce: number;
  perMinute: number;
  /** Between two writes of background work: services count writes far more strictly than reads. */
  writeGapMs: number;
}

export interface Ask {
  service: Service;
  /** Each host has its own limit. */
  host?: string;
  /** A limit of its own inside the host (GitHub counts `graphql` and `search` apart). */
  resource?: string;
  write?: boolean;
  /** How long somebody who is not in the background waits for a limit to pass before being told. */
  inlineMs?: number;
}

/** What an answer said about the limit. */
export interface Seen {
  limited?: boolean;
  /** How long the service asked to wait. */
  waitMs?: number;
  limit?: number;
  remaining?: number;
  /** When the allowance is whole again. */
  resetAt?: number;
  /** An allowance that grows back bit by bit, as Jira Data Center's does. */
  refillPerMs?: number;
}

/** Work that runs by itself. What it does inside `background()` waits for its turn however long that takes. */
export interface Background {
  /** What it is, for the line on the screen ("ABC-214"). */
  what: string;
  /** Stop all, a pause: it keeps waiting where it is, and sends nothing. */
  paused?: () => boolean;
  /** The person ended this piece of work: what waits is let go with an error. */
  stopped?: () => boolean;
  /** It began, or stopped, waiting for a service to let it on. */
  onWait?: (w: Waiting | undefined) => void;
}
export interface Waiting {
  service: Service;
  /** When it goes on, as far as is known. */
  until: number;
}

const here = new AsyncLocalStorage<Background>();
export const background = <T>(b: Background, work: () => Promise<T>): Promise<T> => here.run(b, work);
export const inBackground = (): Background | undefined => here.getStore();

export class StoppedWaiting extends Error {
  constructor() {
    super('It was stopped while it waited.');
    this.name = 'StoppedWaiting';
  }
}

/** What the windows of this PC tell each other: until when a service asked for quiet. */
export interface Share {
  read(): Readonly<Record<string, number>>;
  write(key: string, until: number): void;
}

export interface PaceDeps {
  rules: (s: Service) => Rules;
  share?: Share;
  now?: () => number;
  after?: (ms: number, fn: () => void) => () => void;
  random?: () => number;
}

interface Waiter {
  ask: Ask;
  bg: Background | undefined;
  /** It was told that it waits for a limit. */
  told: boolean;
  go: () => void;
  no: (e: Error) => void;
}
interface Allowance {
  /** Background work waits until then. */
  holdUntil: number;
  /** Background work leaves this much between two, to make the rest of the allowance last. */
  gapMs: number;
}
interface Gate {
  service: Service;
  out: number;
  line: Waiter[];
  /** When each of the last minute's left. */
  sent: number[];
  lastBg: number;
  lastWrite: number;
  /** Limits in a row, and when the last one was. */
  strikes: number;
  struckAt: number;
  /** After a limit: one goes alone, to see whether the service answers again. */
  probing: boolean;
  allow: Map<string, Allowance>;
  wake?: () => void;
}

const MINUTE = 60_000;
const FIRST_COOL = 30_000;
const LONGEST_COOL = 15 * MINUTE;
/** A server's own word is believed up to this; then it is asked again. */
const BELIEVE = 24 * 60 * MINUTE;
/** How long after a limit J.O.B.S asks more slowly; each such stretch without another gives half of the speed back. */
const CAREFUL = 5 * MINUTE;
const RESERVE = 0.1;
const LOOK_AGAIN = 2_000;

export const clock = (at: number): string => new Date(at).toTimeString().slice(0, 5);

export class Pace {
  private readonly gates = new Map<string, Gate>();
  private readonly cool = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;
  private readonly after: (ms: number, fn: () => void) => () => void;

  constructor(private readonly d: PaceDeps) {
    this.now = d.now ?? Date.now;
    this.after =
      d.after ??
      ((ms, fn) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      });
  }

  private static id(a: Pick<Ask, 'service' | 'host'>): string {
    return a.host ? `${a.service}:${a.host}` : a.service;
  }
  private static sub(a: Ask): string {
    return `${Pace.id(a)}|${a.resource ?? ''}`;
  }

  private gate(a: Ask): Gate {
    const id = Pace.id(a);
    let g = this.gates.get(id);
    if (!g) this.gates.set(id, (g = { service: a.service, out: 0, line: [], sent: [], lastBg: -Infinity, lastWrite: -Infinity, strikes: 0, struckAt: -Infinity, probing: false, allow: new Map() }));
    return g;
  }

  /** Until when nobody may ask this (0: now). */
  private coolUntil(a: Ask): number {
    const other = this.d.share?.read() ?? {};
    return Math.max(...[Pace.id(a), Pace.sub(a)].map((k) => Math.max(this.cool.get(k) ?? 0, other[k] ?? 0)));
  }

  /** How long until this service may be asked again (0: now). For work that can choose to do something else first. */
  coolingFor(a: Ask): number {
    return Math.max(0, this.coolUntil(a) - this.now());
  }
  /** The longest quiet any host of this service asked for. */
  quiet(service: Service): number {
    const other = this.d.share?.read() ?? {};
    const until = [...this.cool, ...Object.entries(other)].filter(([k]) => k.split(/[:|]/)[0] === service).map(([, v]) => v);
    return Math.max(0, ...until.map((u) => u - this.now()));
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  private changed(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        // a listener never holds the line up
      }
    }
  }

  /** The services that asked for quiet, with how much of J.O.B.S's work waits for each. For the screen. */
  waits(): { service: Service; until: number; what: string[] }[] {
    const by = new Map<Service, { service: Service; until: number; what: string[] }>();
    for (const g of this.gates.values()) {
      const held = g.line.filter((w) => w.told);
      const until = Math.max(0, ...held.map((w) => this.limitUntil(g, w)));
      if (!held.length || until <= this.now()) continue;
      const had = by.get(g.service) ?? { service: g.service, until: 0, what: [] };
      by.set(g.service, { service: g.service, until: Math.max(had.until, until), what: [...new Set([...had.what, ...held.flatMap((w) => (w.bg ? [w.bg.what] : []))])] });
    }
    return [...by.values()];
  }

  /** The turn to ask. Resolves when it is there; what it gives back is called once with what the answer said. */
  async enter(ask: Ask): Promise<(seen?: Seen) => void> {
    const g = this.gate(ask);
    const bg = here.getStore();
    await new Promise<void>((go, no) => {
      const w: Waiter = { ask, bg, told: false, go, no };
      // a person goes before work in the background
      const at = bg ? g.line.length : g.line.findIndex((x) => x.bg);
      g.line.splice(at < 0 ? g.line.length : at, 0, w);
      this.pump(g);
    });
    let open = true;
    return (seen) => {
      if (!open) return;
      open = false;
      g.out -= 1;
      if (seen) this.learn(g, ask, seen);
      this.pump(g);
    };
  }

  private limitUntil(g: Gate, w: Waiter): number {
    return Math.max(this.coolUntil(w.ask), w.bg ? (g.allow.get(w.ask.resource ?? '')?.holdUntil ?? 0) : 0);
  }

  /** How long this one still waits; `limit`: because of a limit, not of its turn. Infinity: until another one comes back. */
  private wait(g: Gate, w: Waiter): { ms: number; limit: boolean } {
    const now = this.now();
    const limit = this.limitUntil(g, w) - now;
    if (limit > 0) return { ms: limit, limit: true };
    const r = this.d.rules(g.service);
    const careful = Math.max(0.25, 0.5 ** Math.max(0, g.strikes - Math.floor((now - g.struckAt) / CAREFUL)));
    const most = g.probing ? 1 : Math.max(1, Math.floor(r.atOnce * careful));
    // the last place is the person's
    if (g.out >= (w.bg && most > 1 ? most - 1 : most)) return { ms: Infinity, limit: false };
    const waits = [0];
    const sent = g.sent.filter((t) => t > now - MINUTE);
    g.sent = sent;
    const many = Math.max(1, Math.floor(r.perMinute * careful * (w.bg ? 0.7 : 1)));
    if (sent.length >= many) waits.push(sent[sent.length - many]! + MINUTE - now);
    if (w.bg) {
      waits.push(g.lastBg + (g.allow.get(w.ask.resource ?? '')?.gapMs ?? 0) - now);
      if (w.ask.write) waits.push(g.lastWrite + r.writeGapMs - now);
    }
    return { ms: Math.max(...waits), limit: false };
  }

  private pump(g: Gate): void {
    g.wake?.();
    delete g.wake;
    let soonest = Infinity;
    let told = false;
    for (const w of [...g.line]) {
      const out = (then: () => void): void => {
        g.line.splice(g.line.indexOf(w), 1);
        if (w.told) told = true;
        if (w.told) w.bg?.onWait?.(undefined);
        then();
      };
      if (w.bg?.stopped?.()) {
        out(() => w.no(new StoppedWaiting()));
        continue;
      }
      const { ms, limit } = this.wait(g, w);
      if (ms > 0 && limit && !w.bg && ms > (w.ask.inlineMs ?? 5_000)) {
        const name = SERVICE_NAME[g.service];
        out(() => w.no(new RateLimitError(`HTTP 429: ${name} asked J.O.B.S to slow down. It can be asked again at ${clock(this.now() + ms)}.`, ms, 429)));
        continue;
      }
      if (ms <= 0 && !w.bg?.paused?.()) {
        const now = this.now();
        g.out += 1;
        g.sent.push(now);
        if (w.bg) g.lastBg = now;
        if (w.ask.write) g.lastWrite = now;
        out(w.go);
        continue;
      }
      if (limit && !w.told) {
        w.told = told = true;
        w.bg?.onWait?.({ service: g.service, until: this.now() + ms });
      }
      // who can be stopped, or is paused, is looked at again soon
      soonest = Math.min(soonest, w.bg?.stopped || w.bg?.paused ? Math.min(Math.max(ms, 250), LOOK_AGAIN) : Math.max(ms, 1));
    }
    if (Number.isFinite(soonest)) g.wake = this.after(soonest, () => this.pump(g));
    if (told) this.changed();
  }

  /** Tells it about a limit that was met outside `enter` (a chat Copilot runs by itself). */
  limited(ask: Ask, waitMs?: number): void {
    const g = this.gate(ask);
    this.learn(g, ask, { limited: true, ...(waitMs !== undefined ? { waitMs } : {}) });
    this.pump(g);
  }

  private quietUntil(key: string, until: number): void {
    if (until <= (this.cool.get(key) ?? 0)) return;
    this.cool.set(key, until);
    this.d.share?.write(key, until);
    this.changed();
  }

  private learn(g: Gate, ask: Ask, seen: Seen): void {
    const now = this.now();
    if (seen.limited) {
      // several that were under way together met the same limit: that is one
      if (now - g.struckAt > 1_000) g.strikes = Math.min(6, g.strikes + 1);
      g.struckAt = now;
      g.probing = true;
      const ms = Math.min(BELIEVE, Math.max(1_000, seen.waitMs ?? Math.min(LONGEST_COOL, FIRST_COOL * 2 ** (g.strikes - 1))));
      // a little later than asked, and not all windows in the same second
      this.quietUntil(Pace.id(ask), now + ms + Math.min(5_000, ms * 0.1) * (this.d.random ?? Math.random)());
      return;
    }
    g.probing = false;
    if (now - g.struckAt > CAREFUL * g.strikes) g.strikes = 0;
    const { limit, remaining } = seen;
    if (limit === undefined || remaining === undefined || limit <= 0) return;
    const spare = remaining - Math.ceil(limit * RESERVE);
    const back = (n: number): number => (seen.refillPerMs ? n / seen.refillPerMs : Math.max(0, (seen.resetAt ?? now) - now));
    if (remaining <= 0) this.quietUntil(Pace.sub(ask), now + Math.min(BELIEVE, back(1)));
    g.allow.set(ask.resource ?? '', {
      holdUntil: spare > 0 ? 0 : now + Math.min(BELIEVE, back(1 - spare)),
      gapMs: spare > 0 && remaining < limit / 2 ? Math.min(MINUTE, seen.refillPerMs ? 1 / seen.refillPerMs : back(0) / spare) : 0,
    });
  }
}
