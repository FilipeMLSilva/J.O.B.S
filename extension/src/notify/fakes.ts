// Fakes for the notification tests: a toast port that records, a clock and timers the test moves by hand, a command
// port with a registry. Test-only; no `vscode`.

import type { StoredEvent } from '../inbox/feedTypes.js';
import { MemoryHistoryStore } from './history.js';
import { NotifyService } from './service.js';
import { DEFAULT_NOTIFY_SETTINGS, type CommandPort, type ItemState, type NotifyDeps, type NotifySettings, type TimerHandle, type Toast } from './types.js';

export class FakeClock {
  t = Date.UTC(2026, 9, 8, 12, 0, 0);
  private timers: { at: number; fn: () => void; dead: boolean }[] = [];
  now = (): number => this.t;
  schedule = (ms: number, fn: () => void): TimerHandle => {
    const timer = { at: this.t + ms, fn, dead: false };
    this.timers.push(timer);
    return { cancel: () => void (timer.dead = true) };
  };
  advance(ms: number): void {
    this.t += ms;
    for (const timer of this.timers.filter((x) => !x.dead && x.at <= this.t)) {
      timer.dead = true;
      timer.fn();
    }
  }
}

export class FakeCommands implements CommandPort {
  registered = new Set<string>();
  calls: { command: string; args: unknown }[] = [];
  results = new Map<string, unknown>();
  /** When set, `run` of this command waits for `release()`. */
  hold: Promise<void> | undefined;
  async has(command: string): Promise<boolean> {
    return this.registered.has(command);
  }
  async run(command: string, args: unknown): Promise<unknown> {
    this.calls.push({ command, args });
    if (this.hold) await this.hold;
    return this.results.get(command);
  }
}

export interface Rig {
  svc: NotifyService;
  clock: FakeClock;
  toasts: Toast[];
  commands: FakeCommands;
  store: MemoryHistoryStore;
  said: string[];
  settings: NotifySettings;
  autonomous: { on: boolean };
  states: Map<string, ItemState>;
  /** Where the person is looking; the toast policy reads it (no toast while the cockpit is in front). */
  focus: { window: boolean; cockpit: boolean };
  /** The soft tones played, in order. */
  chimes: string[];
}

export function rig(over: Partial<NotifySettings> = {}, opts: { initial?: ConstructorParameters<typeof MemoryHistoryStore>[0] } = {}): Rig {
  const clock = new FakeClock();
  const toasts: Toast[] = [];
  const commands = new FakeCommands();
  const store = new MemoryHistoryStore(opts.initial ?? []);
  const said: string[] = [];
  const settings: NotifySettings = { ...DEFAULT_NOTIFY_SETTINGS, ...over };
  const autonomous = { on: false };
  const states = new Map<string, ItemState>();
  const focus = { window: false, cockpit: false };
  const chimes: string[] = [];
  const deps: NotifyDeps = {
    toasts: { show: (t) => void toasts.push(t) },
    history: store,
    commands,
    settings: () => settings,
    now: clock.now,
    schedule: clock.schedule,
    autonomous: () => autonomous.on,
    focus: () => focus,
    chime: (c) => void chimes.push(c),
    itemState: (_kind, item) => states.get(item),
    notAvailable: (m) => void said.push(m),
  };
  return { svc: new NotifyService(deps), clock, toasts, commands, store, said, settings, autonomous, states, focus, chimes };
}

export const PR = 'ghe.example.test/acme/widget-api#12';

export function ev(type: StoredEvent['type'], over: Partial<StoredEvent> = {}): StoredEvent {
  const ticket = over.kind === 'ticket';
  return {
    kind: ticket ? 'ticket' : 'pr',
    item: ticket ? 'ABC-101' : PR,
    type,
    title: ticket ? 'A ticket' : 'Remove request',
    url: 'https://ghe.example.test/x',
    actor: 'bob-dev',
    tone: 'info',
    count: 1,
    from: null,
    to: null,
    commits: [],
    files: [],
    additions: 0,
    deletions: 0,
    compared: false,
    summary: `${type} on the item.`,
    at: 0,
    ...over,
  };
}
