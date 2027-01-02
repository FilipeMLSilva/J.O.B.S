// The pace keeper of this window, and the small file through which the windows of this PC (and the flows' own process) tell each other that a service asked for
// quiet. A limit belongs to the account, not to a window. Free of `vscode`.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tunable } from '../resilience/tunables.js';
import { Pace, type Rules, type Service, type Share } from './pace.js';

const RULES: Readonly<Record<Service, () => Rules>> = {
  jira: () => ({ atOnce: tunable('pace.jira.atOnce'), perMinute: tunable('pace.jira.perMinute'), writeGapMs: tunable('jira.massActionGapSeconds') * 1000 }),
  github: () => ({ atOnce: tunable('pace.github.atOnce'), perMinute: tunable('pace.github.perMinute'), writeGapMs: 2_000 }),
  confluence: () => ({ atOnce: 3, perMinute: 60, writeGapMs: 5_000 }),
  servicenow: () => ({ atOnce: 3, perMinute: 60, writeGapMs: 5_000 }),
  ai: () => ({ atOnce: tunable('pace.ai.atOnce'), perMinute: tunable('pace.ai.perMinute'), writeGapMs: 0 }),
};

const READ_EVERY_MS = 1_000;

/** A file that cannot be read or written costs the other windows the news, never this one its work. */
export class FileShare implements Share {
  private had: Record<string, number> = {};
  private readAt = -Infinity;
  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {}

  read(): Readonly<Record<string, number>> {
    if (this.now() - this.readAt >= READ_EVERY_MS) this.load();
    return this.had;
  }
  private load(): void {
    this.readAt = this.now();
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, unknown>;
      this.had = Object.fromEntries(Object.entries(v && typeof v === 'object' ? v : {}).filter((e): e is [string, number] => typeof e[1] === 'number' && e[1] > this.now()));
    } catch {
      // not there, or half written: what is known stays
      this.had = Object.fromEntries(Object.entries(this.had).filter(([, u]) => u > this.now()));
    }
  }
  write(key: string, until: number): void {
    this.load();
    if ((this.had[key] ?? 0) >= until) return;
    this.had = { ...this.had, [key]: until };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.had), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      // this window knows it in any case
    }
  }
}

let file: FileShare | undefined;
let shared: Pace | undefined;
export function pace(): Pace {
  shared ??= new Pace({ rules: (s) => RULES[s](), share: { read: () => file?.read() ?? {}, write: (k, u) => file?.write(k, u) } });
  return shared;
}
/** Where the windows meet: `<storage>/pace.json`. Called once as J.O.B.S starts. */
export function sharePace(storagePath: string): void {
  file = new FileShare(path.join(storagePath, 'pace.json'));
}
/** For the tests. */
export function setPace(p: Pace | undefined): void {
  shared = p;
}
