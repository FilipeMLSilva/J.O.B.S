// The flows go on while this PC is on, also with VS Code closed. A small J.O.B.S process of the person's own account carries them; it has no
// window and no rights of its own. While VS Code is open it stands back, so a notice is shown where the person is. What needs VS Code (a step that uses a model)
// waits for it, and says so. This file is the part both sides share and the loop itself; `headless/src/background.ts` gives it the real ports. Free of `vscode`.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { retry } from '../fileLock.js';
import type { InboxFilters } from '../inbox/engine.js';
import type { InboxSnapshot } from '../inbox/types.js';
import type { FlowEvent } from './runner.js';
import type { StepDef } from './types.js';

export const BEAT_MS = 30_000;
/** A sign of life older than this is one of a process that is gone. */
export const ALIVE_MS = 100_000;
export const NEEDS_EDITOR = 'This step uses a model: it goes on when VS Code is open.';

/** What the process needs to know; written by VS Code when the switch goes on, and never with a token in it. */
export interface BackgroundConfig {
  /** This very process file: another one here means a newer J.O.B.S took over. */
  script: string;
  settings: Readonly<Record<string, unknown>>;
  /** Windows: the small program that reads the tokens of this person and shows a notice. */
  helper?: string;
  /** What the person hid from the lists. */
  hide?: InboxFilters;
  /** May the tokens be read from the keychain of this PC? (`jobs.secrets.keychainMirror`) */
  secrets?: boolean;
}

const dirOf = (storage: string): string => path.join(storage, 'flows');
export const configFile = (storage: string): string => path.join(dirOf(storage), 'background.config');
const beatFile = (storage: string, who: 'window' | 'background'): string => path.join(dirOf(storage), `${who}.alive`);

let written = 0;
const write = async (file: string, text: string): Promise<void> => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}-${++written}.tmp`;
  await fs.writeFile(tmp, text, 'utf8');
  await retry(() => fs.rename(tmp, file));
};

export const beat = (storage: string, who: 'window' | 'background', now: number): Promise<void> => write(beatFile(storage, who), JSON.stringify({ at: now, pid: process.pid })).catch(() => undefined);
export async function alive(storage: string, who: 'window' | 'background', now: number): Promise<number | undefined> {
  try {
    const b = JSON.parse(await fs.readFile(beatFile(storage, who), 'utf8')) as { at?: unknown; pid?: unknown };
    return typeof b.at === 'number' && typeof b.pid === 'number' && now - b.at < ALIVE_MS && b.at - now < ALIVE_MS ? b.pid : undefined;
  } catch {
    return undefined;
  }
}
export const gone = (storage: string, who: 'window' | 'background'): Promise<void> => fs.rm(beatFile(storage, who), { force: true }).catch(() => undefined);

export const writeConfig = (storage: string, c: BackgroundConfig): Promise<void> => write(configFile(storage), `${JSON.stringify(c, null, 2)}\n`);
export async function readConfig(storage: string): Promise<BackgroundConfig | undefined> {
  try {
    const c = JSON.parse(await fs.readFile(configFile(storage), 'utf8')) as BackgroundConfig;
    return typeof c.script === 'string' && c.settings && typeof c.settings === 'object' ? c : undefined;
  } catch {
    return undefined;
  }
}
/** The switch went off: the process sees it at its next look and ends. */
export const dropConfig = (storage: string): Promise<void> => fs.rm(configFile(storage), { force: true });

export interface Work {
  runner: { tick(): Promise<void>; listens(): Promise<boolean>; onEvent(ev: FlowEvent): Promise<void>; idle(): Promise<void> };
  /** What is new in the person's list since the last look; only asked while a flow waits for it. */
  news(): Promise<FlowEvent[]>;
  close(): Promise<void>;
}

export interface LoopPorts {
  storage: string;
  script: string;
  /** Starts what the work needs (the sidecar, the connections). Asked for only when no window is open, and closed again when one opens. */
  open(): Promise<Work>;
  now(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

/** How often the tickets and pull requests are read while a flow waits for one. */
export const NEWS_MS = 3 * 60_000;

const same = (a: string, b: string): boolean => (process.platform === 'linux' ? path.resolve(a) === path.resolve(b) : path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase());

/** Runs until the switch is off, a newer J.O.B.S has its place, or another one is already at work. Says why it ended. */
export async function backgroundLoop(p: LoopPorts): Promise<string> {
  const other = await alive(p.storage, 'background', p.now());
  if (other !== undefined && other !== process.pid) return 'another one is at work';
  let news = -Infinity;
  let work: Work | undefined;
  const rest = async (): Promise<void> => {
    const w = work;
    work = undefined;
    if (!w) return;
    await w.runner.idle().catch(() => undefined);
    await w.close().catch(() => undefined);
  };
  try {
    for (;;) {
      const c = await readConfig(p.storage);
      if (!c) return 'it was switched off';
      if (!same(c.script, p.script)) return 'another version took its place';
      const now = p.now();
      await beat(p.storage, 'background', now);
      if ((await alive(p.storage, 'window', now)) !== undefined) await rest();
      else {
        // one failure is one look lost, never the end of the process
        try {
          work ??= await p.open();
          await work.runner.tick();
          if (now - news >= NEWS_MS && (await work.runner.listens())) {
            news = now;
            for (const ev of await work.news()) await work.runner.onEvent(ev);
          }
        } catch (err) {
          p.log(err instanceof Error ? err.message : String(err));
        }
      }
      await p.sleep(BEAT_MS);
    }
  } finally {
    await rest();
    if ((await alive(p.storage, 'background', p.now())) === process.pid) await gone(p.storage, 'background');
  }
}

export interface KeeperPorts {
  storage: string;
  /** A flow is on and the person allows it. */
  wanted(): Promise<boolean>;
  config(): BackgroundConfig;
  start(): void;
  signIn(on: boolean): Promise<void>;
  now(): number;
}

/**
 * Called at every sign of life of a window: what the process reads is as the settings are, it runs, and it starts at sign-in; or, when no flow is on or the
 * person does not want it, none of the three. Only a change writes or calls anything. Two windows may both start it: the second process sees the first and ends.
 */
export function backgroundKeeper(p: KeeperPorts): () => Promise<void> {
  let last: string | undefined;
  let busy: Promise<void> = Promise.resolve();
  const keep = async (): Promise<void> => {
    if (!(await p.wanted())) {
      if (last === 'off' || (last === undefined && !(await readConfig(p.storage)))) return;
      await dropConfig(p.storage);
      await p.signIn(false);
      last = 'off';
      return;
    }
    const c = p.config();
    const text = JSON.stringify(c);
    if (text !== last || !(await readConfig(p.storage))) {
      await writeConfig(p.storage, c);
      await p.signIn(true);
      last = text;
    }
    if ((await alive(p.storage, 'background', p.now())) === undefined) p.start();
  };
  return () => (busy = busy.catch(() => undefined).then(keep));
}

/** Only what is free runs without VS Code; a review waits too, for the record of decisions of the window. */
export const holdWithoutEditor = (def: StepDef): string | undefined => (def.spends ? NEEDS_EDITOR : def.id === 'write.post-review' ? 'A review is posted when VS Code is open.' : undefined);

/** The new pull requests and tickets of a look, as the events a flow waits for, with their titles. */
export function eventsOf(snapshot: InboxSnapshot, fresh: { prs: readonly string[]; tickets: readonly string[] }): FlowEvent[] {
  const title = new Map(snapshot.result?.groups.flatMap((g) => [...g.prs.map((x) => [`${x.repo}#${x.number}`, x.title] as const), ...g.tickets.map((x) => [x.key, x.summary] as const)]));
  return [
    ...fresh.prs.map((pr): FlowEvent => ({ use: 'on.pr-opened', given: { pr, title: title.get(pr) ?? '' } })),
    ...fresh.tickets.map((ticket): FlowEvent => ({ use: 'on.ticket-assigned', given: { ticket, title: title.get(ticket) ?? '' } })),
  ];
}
