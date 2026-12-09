//

import type { Memento } from './switch.js';

export const ADHOC_COUNTER_KEY = 'jobs.adhoc.counter.v1';
export const ADHOC_NAMES_KEY = 'jobs.adhoc.names.v1';
/** A name reserved for a chat that is about to be opened ("New topic") waits this long for that chat's first turn. */
export const RESERVED_MS = 120_000;

export const adhocTitle = (n: number): string => `Ad-Hoc #${n}`;
export const ADHOC_TITLE_RE = /^Ad-Hoc #\d+$/;
/** The longest name a rename takes (the chat's History title and the queue row stay readable). */
export const ADHOC_NAME_MAX = 80;

/**
 * a new name for ad-hoc work, as typed in the cockpit: trimmed, one line, at most ADHOC_NAME_MAX characters. A name that is
 * another kind of chat's (`Dev - ABC-1`, the Setup chat: `isReserved`), or that another chat already has (`taken`), is refused, because the
 * chat switcher files chats by title and would mix them up. Pure.
 */
export function cleanAdhocName(raw: string, opts: { isReserved: (name: string) => boolean; taken: (name: string) => boolean }): { name: string } | { error: string } {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) return { error: 'The name is empty.' };
  if (name.length > ADHOC_NAME_MAX) return { error: `The name is longer than ${ADHOC_NAME_MAX} characters.` };
  if (opts.isReserved(name)) return { error: `"${name}" is the name of another kind of chat (a ticket's Dev, Review or PO chat, or the Setup chat).` };
  if (opts.taken(name)) return { error: `Another chat is already called "${name}".` };
  return { name };
}

interface Reserved {
  name: string;
  at: number;
}

export class AdHocNames {
  private reserved: Reserved | undefined;
  /** Highest number handed out in this process: the memento write is not awaited, so this keeps the counter monotonic whatever the memento says. */
  private floor = 0;

  constructor(
    private readonly memento: Memento,
    private readonly now: () => number = Date.now,
  ) {}

  private counter(): number {
    const raw = this.memento.get<number>(ADHOC_COUNTER_KEY);
    return Math.max(this.floor, typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 0);
  }

  private names(): Record<string, string> {
    const raw = this.memento.get<Record<string, string>>(ADHOC_NAMES_KEY);
    return raw && typeof raw === 'object' ? raw : {};
  }

  /** The next number, taken for good. */
  private take(): string {
    const n = this.counter() + 1;
    this.floor = n;
    void this.memento.update(ADHOC_COUNTER_KEY, n);
    return adhocTitle(n);
  }

  /** The name of the chat with this key: the one it already has, else a reserved one (see `reserveNext`), else the next number. */
  nameFor(chatKey: string): string {
    const known = this.names()[chatKey];
    if (known) return known;
    let name: string;
    if (this.reserved && this.now() - this.reserved.at < RESERVED_MS) {
      name = this.reserved.name;
      this.reserved = undefined;
    } else {
      name = this.take();
    }
    void this.memento.update(ADHOC_NAMES_KEY, { ...this.names(), [chatKey]: name });
    return name;
  }

  /** "New topic" is about to open a chat: take its number now (so the chat can be renamed to it) and hand it to the next chat that starts. */
  reserveNext(): string {
    if (this.reserved && this.now() - this.reserved.at < RESERVED_MS) return this.reserved.name;
    const name = this.take();
    this.reserved = { name, at: this.now() };
    return name;
  }

  /** ad-hoc work renamed by the person: every chat filed under `from` is now `to` (the counter does not move). The count renamed. */
  rename(from: string, to: string): number {
    const names = this.names();
    let n = 0;
    for (const [key, name] of Object.entries(names)) {
      if (name === from) {
        names[key] = to;
        n++;
      }
    }
    if (n > 0) void this.memento.update(ADHOC_NAMES_KEY, { ...names });
    return n;
  }

  /** True when `title` names ad-hoc work: an `Ad-Hoc #n`, or a name the person gave an ad-hoc chat. */
  isAdhoc(title: string | undefined): boolean {
    if (!title) return false;
    return ADHOC_TITLE_RE.test(title) || Object.values(this.names()).includes(title);
  }
}
