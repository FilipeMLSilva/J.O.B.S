//

import { poTools } from './poTools.js';

export interface ChatRecord {
  /** The chat's History title: `Dev - ABC-1`, `Review - PR-12`, `PO - ABC-1`. One record per title. */
  title: string;
  /** `Uri.toString()` of the session resource. */
  uri: string;
  lastSeen: number;
}

export interface ChatStore {
  get(title: string): ChatRecord | undefined;
  put(rec: ChatRecord): void;
  remove(title: string): void;
  all(): ChatRecord[];
}

export class MemoryChatStore implements ChatStore {
  private readonly m = new Map<string, ChatRecord>();
  get(title: string): ChatRecord | undefined {
    const r = this.m.get(title);
    return r ? { ...r } : undefined;
  }
  put(rec: ChatRecord): void {
    this.m.set(rec.title, { ...rec });
  }
  remove(title: string): void {
    this.m.delete(title);
  }
  all(): ChatRecord[] {
    return [...this.m.values()].map((r) => ({ ...r }));
  }
}

/** A key/value memento (`ExtensionContext.globalState`). */
export interface Memento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void> | void;
}

export const CHAT_STORE_KEY = 'jobs.chats.v1';

export const SETTLED_KEY = 'jobs.chats.approvalsSettled.v1';
/** The sessions whose approvals J.O.B.S has set once, the newest 500, in globalState: Manual chosen by the person stays after a window reload. */
export function settledApprovals(memento: Memento): { has(session: string): boolean; add(session: string): void } {
  const read = (): string[] => {
    const raw = memento.get<unknown>(SETTLED_KEY);
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  };
  return {
    has: (s) => read().includes(s),
    add: (s) => {
      const had = read();
      if (!had.includes(s)) void memento.update(SETTLED_KEY, [...had, s].slice(-500));
    },
  };
}

/** {title -> uri} in globalState, so a switch survives a window reload (Local sessions are restored with their resource). */
export class MementoChatStore implements ChatStore {
  constructor(private readonly memento: Memento) {}
  private read(): Record<string, ChatRecord> {
    const raw = this.memento.get<Record<string, ChatRecord>>(CHAT_STORE_KEY);
    return raw && typeof raw === 'object' ? raw : {};
  }
  get(title: string): ChatRecord | undefined {
    const r = this.read()[title];
    return r && typeof r.uri === 'string' && r.uri ? r : undefined;
  }
  put(rec: ChatRecord): void {
    void this.memento.update(CHAT_STORE_KEY, { ...this.read(), [rec.title]: rec });
  }
  remove(title: string): void {
    const { [title]: _gone, ...rest } = this.read();
    void this.memento.update(CHAT_STORE_KEY, rest);
  }
  all(): ChatRecord[] {
    return Object.values(this.read()).filter((r) => r && typeof r.uri === 'string' && r.uri);
  }
}

/**
 * Caveats 2 and 6: a Copilot CLI (agent host) session as the link VS Code's own session opener takes (`agent-host-session://<provider>/<id>`,
 * VS Code 1.142 `agentHostOpenSessionLinkOpener`): opening it loads that session INTO the open Chat view (revealed if it is already there)
 * instead of a new editor beside it. Undefined for any other session (a local one keeps the editor-then-panel route).
 */
export function sessionLinkOf(uri: string): string | undefined {
  const m = /^agent-host-([a-z0-9][a-z0-9-]*):\/+([^/?#]+)$/i.exec(uri.trim());
  return m ? `agent-host-session://${m[1]!.toLowerCase()}/${m[2]}` : undefined;
}

/** Reads `sessionResource` from an opaque `toolInvocationToken` (an implementation detail of VS Code, accepted by the user). */
export function sessionUriOf(token: unknown): string | undefined {
  const res = (token as { sessionResource?: unknown } | null | undefined)?.sessionResource;
  if (!res || typeof res !== 'object') return undefined;
  const r = res as { scheme?: unknown; toString?: () => string };
  if (typeof r.scheme !== 'string' || typeof r.toString !== 'function') return undefined;
  const text = r.toString();
  return typeof text === 'string' && text.startsWith(`${r.scheme}:`) ? text : undefined;
}

export const CMD_SIDE = 'workbench.action.chat.openSessionInNewEditorGroup';
export const CMD_EDITOR = 'workbench.action.chat.openSessionInEditorGroup';
export const CMD_TO_VIEW = 'workbench.action.chat.openInSidebar';
export const HISTORY_COMMANDS = ['workbench.action.chat.history', 'workbench.action.chat.showHistory', 'workbench.action.chat.openHistory'];

export interface SwitchPorts {
  exec(command: string, ...args: unknown[]): Promise<unknown>;
  /** The command ids this host knows. */
  commands(): Promise<readonly string[]>;
  /** A real Uri from its text. */
  parseUri(text: string): unknown;
  /** `vscode.open(uri, { viewColumn: Beside })`. */
  openBeside(uri: unknown): Promise<void>;
  /** `vscode.open(uri)` with no column: for a chat that is already open, it keeps its tab where it is and activates it. */
  focusOpen(uri: unknown): Promise<void>;
  /** The session Uris (as text) of the chat tabs that are open, when the host can read them. Absent: only the tab labels say whether a chat is open. */
  openUris?(): string[];
  /** Opens a session link (`sessionLinkOf`) through VS Code's openers; true when one handled it. Absent: that route is skipped. */
  openLink?(link: string): Promise<boolean>;
  /** whether VS Code has this session archived, read now; undefined when VS Code does not list the session. */
  sessionArchived?(uri: string): Promise<boolean | undefined>;
  /** the newest session VS Code lists under this title (created at or after `since`), and whether it is archived;
   * undefined when none is listed. A chat stopped (and archived) before its first J.O.B.S call was never recorded. */
  titleSession?(title: string, since: number): Promise<{ uri: string; archived: boolean } | undefined>;
  /** An archived chat's link was dropped and a new chat takes its title (it is given the old one's conversation). */
  replaced?(title: string, oldUri: string): void;
  /** unarchives the session (VS Code's own `agentSession.unarchive`); true when VS Code took it. */
  unarchive?(uri: string): Promise<boolean>;
  /** The labels of the open tabs that could be a chat (the caller filters by group, not by class name). */
  tabLabels(): string[];
  /** Activates the tab with this label; false when none. */
  activateTab(label: string): Promise<boolean>;
  /** The title of the chat that is current (the active tab's label when it is a chat), or undefined. */
  currentChatTitle(): string | undefined;
  toast(message: string, ...buttons: string[]): Promise<string | undefined>;
  sleep(ms: number): Promise<void>;
  trace(line: string): void;
  /** A switch that failed everywhere is a breakage (the standing rule): a sanitised report, no free text. */
  report(stage: string, sample: string): void;
}

export type SwitchHow = 'command' | 'view' | 'open' | 'focus' | 'tab' | 'current' | 'created' | 'pending' | 'none' | 'failed';

/** After a chat is created its Uri is only learnt at its first turn: for this long a click on the same title does not create a second one. */
export const PENDING_CREATE_MS = 120_000;
/** How long a chat J.O.B.S opened may claim its title with its first J.O.B.S call (the agent's first turn can take a while). */
export const EXPECT_MS = 600_000;

export interface SwitchOutcome {
  ok: boolean;
  how: SwitchHow;
  title: string;
  message?: string;
}

export interface FocusOptions {
  /** Where the chat lands: in the Chat view (the default since caveat 6: the open chat switches session) or beside the cockpit. */
  target?: 'side-editor' | 'chat-view';
  /** Only switch; never create. A plain click in the cockpit no longer sets it: it creates the chat when none is recorded. */
  focusOnly?: boolean;
  /** Creates the chat once: `newChat`, `/rename`, the opener. Called only when no record exists. */
  create?: () => Promise<unknown>;
  /** The session recorded on the item's handoff (chats/sessionIdentity.ts). Used before the title's own record, which stays the fallback. */
  uri?: string;
}

export class ChatSwitcher {
  private readonly inflight = new Map<string, Promise<SwitchOutcome>>();
  /** Title -> when its chat was created here and its Uri was not yet recorded. */
  private readonly justCreated = new Map<string, number>();

  constructor(
    private readonly store: ChatStore,
    private readonly p: SwitchPorts,
    private readonly now: () => number = Date.now,
  ) {}

  has(title: string): boolean {
    return this.store.get(title) !== undefined;
  }

  /** The chat's Uri was seen (a @jobs request or a J.O.B.S tool call from it): remember it. Idempotent. */
  /** Every recorded link. */
  records(): ChatRecord[] {
    return this.store.all();
  }

  /** The title a session is recorded under, if any. */
  titleOfUri(uri: string | undefined): string | undefined {
    if (!uri) return undefined;
    return this.store.all().find((r) => r.uri === uri)?.title;
  }

  /** The session recorded for a title, if any. */
  uriOf(title: string): string | undefined {
    return this.store.get(title)?.uri;
  }

  /** J.O.B.S made (or reused) this session for the item itself (a background dispatch): it is the item's chat. A session filed under another item is not taken from it. */
  link(title: string, uri: string): boolean {
    const other = this.titleOfUri(uri);
    if (other !== undefined && other !== title) return false;
    const was = this.store.get(title);
    this.store.put({ title, uri, lastSeen: Date.now() });
    this.justCreated.delete(title);
    if (was?.uri !== uri) this.p.trace(`[jobs-chats] ${title}: session recorded (J.O.B.S made it in the background)`);
    return true;
  }

  /** Whether VS Code lists this session as archived; undefined when it cannot tell. */
  async archived(uri: string): Promise<boolean | undefined> {
    return this.p.sessionArchived ? this.p.sessionArchived(uri).catch(() => undefined) : undefined;
  }

  /** J.O.B.S is opening a chat for this title right now: its first J.O.B.S call may claim the title (see `capture`). */
  expect(title: string): void {
    this.justCreated.set(title, this.now());
  }

  /** Was a chat for this title opened by J.O.B.S in the last `EXPECT_MS`? */
  expecting(title: string): boolean {
    const t = this.justCreated.get(title);
    return t !== undefined && this.now() - t < EXPECT_MS;
  }

  /**
   * Files the calling chat's session under `title`. Refused (false) when the session is already filed under ANOTHER item (a chat is one item:
   * a chat that inspects another item's handoff never becomes it), when the title already has another session and J.O.B.S did not just open
   * a chat for it (a link is replaced only by the chat J.O.B.S opened), and, with `needExpected`, when J.O.B.S did not just open a chat for it.
   */
  capture(title: string, token: unknown, opts: { needExpected?: boolean } = {}): boolean {
    const uri = sessionUriOf(token);
    if (!uri) return false;
    const was = this.store.get(title);
    if (was?.uri === uri) return true;
    const other = this.titleOfUri(uri);
    if (other !== undefined && other !== title) {
      this.p.trace(`[jobs-chats] ${title}: not recorded, this chat is already ${other}`);
      return false;
    }
    const expected = this.expecting(title);
    if ((was && !expected) || (opts.needExpected && !expected)) {
      this.p.trace(`[jobs-chats] ${title}: not recorded, J.O.B.S did not open this chat for it${was ? ' (its own chat stays linked)' : ''}`);
      return false;
    }
    this.store.put({ title, uri, lastSeen: Date.now() });
    this.justCreated.delete(title);
    this.p.trace(`[jobs-chats] ${title}: session recorded${was ? ' (replaced a changed one)' : ''}`);
    return true;
  }

  /** One switch per title at a time; a second call joins the first. */
  focus(title: string, opts: FocusOptions = {}): Promise<SwitchOutcome> {
    poTools.opens({ title });
    const running = this.inflight.get(title);
    if (running) return running;
    const run = this.run(title, opts).finally(() => this.inflight.delete(title));
    this.inflight.set(title, run);
    return run;
  }

  private async run(title: string, opts: FocusOptions): Promise<SwitchOutcome> {
    // The handoff's session first. It is stamped only from the chat recorded under this title, so when the two differ the title's
    // record is the newer link (a chat J.O.B.S opened again) and wins.
    const known = this.store.get(title);
    if (opts.uri && known && known.uri !== opts.uri) this.p.trace(`[jobs-chats] ${title}: its handoff names an older session; the newer link is used`);
    const rec: ChatRecord | undefined = opts.uri && (!known || known.uri === opts.uri) ? { title, uri: opts.uri, lastSeen: known?.lastSeen ?? 0 } : known;
    if (rec) {
      const out = await this.switchTo(rec, opts);
      if (out.ok || !opts.create || this.store.get(title)) return out;
      return this.create(title, opts);
    }
    // No record. A tab or the current chat may already be it (a chat opened before this window, or before a Uri was learnt).
    if (this.p.currentChatTitle() === title) return { ok: true, how: 'current', title };
    if (this.p.tabLabels().includes(title) && (await this.p.activateTab(title))) return { ok: true, how: 'tab', title };
    if (opts.focusOnly || !opts.create) return { ok: false, how: 'none', title, message: 'This item has no chat yet.' };
    // Created a moment ago and not yet recorded (the Uri arrives with its first turn): it exists, so do not make a second one.
    const made = this.justCreated.get(title);
    if (made !== undefined && this.now() - made < PENDING_CREATE_MS) {
      const listed = await this.p.titleSession?.(title, made - 5_000).catch(() => undefined);
      if (!listed) return { ok: true, how: 'pending', title, message: 'The chat was just opened; it is recorded at its first message.' };
      this.justCreated.delete(title);
      if (!listed.archived) {
        this.p.trace(`[jobs-chats] ${title}: recorded from VS Code's sessions before its first message`);
        const rec: ChatRecord = { title, uri: listed.uri, lastSeen: this.now() };
        this.store.put(rec);
        return this.switchTo(rec, opts);
      }
      this.p.trace(`[jobs-chats] ${title}: the chat opened a moment ago was archived before its first message; a new chat opens`);
    }
    return this.create(title, opts);
  }

  private async create(title: string, opts: FocusOptions): Promise<SwitchOutcome> {
    if (!opts.create) return { ok: false, how: 'none', title, message: 'This item has no chat yet.' };
    // Expected BEFORE the chat exists: its first J.O.B.S call can arrive while `create` is still running.
    this.justCreated.set(title, this.now());
    try {
      await opts.create();
      this.justCreated.set(title, this.now());
      return { ok: true, how: 'created', title };
    } catch (err) {
      this.justCreated.delete(title);
      const message = err instanceof Error ? err.message : String(err);
      this.p.trace(`[jobs-chats] ${title}: could not create the chat - ${message}`);
      return { ok: false, how: 'failed', title, message };
    }
  }

  private async switchTo(rec: ChatRecord, opts: FocusOptions): Promise<SwitchOutcome> {
    const title = rec.title;
    // an archived session opens read-only (no input, so no job can run in it). It is unarchived first, as the person would from
    // the sessions list. It is unarchived even when it does not read as archived yet: VS Code writes the flag to disk late, and unarchiving a
    // session that is not archived changes nothing. When it is archived and cannot be unarchived, the link is dropped: the caller opens a new chat.
    const archived = this.p.sessionArchived ? await this.p.sessionArchived(rec.uri).catch(() => undefined) : undefined;
    if (archived) {
      this.p.replaced?.(title, rec.uri);
      this.forget(title);
      this.p.trace(`[jobs-chats] ${title}: its chat is archived; its link was dropped, so a new chat opens`);
      return { ok: false, how: 'none', title, message: 'Its chat was archived: a new chat is opened.' };
    }
    if (archived === false && this.p.unarchive) {
      await this.p.unarchive(rec.uri).catch(() => false);
    }
    const known = new Set(await this.p.commands().catch(() => [] as readonly string[]));
    const resource = this.p.parseUri(rec.uri);
    const errors: string[] = [];
    const tryCmd = async (steps: () => Promise<void>, how: SwitchHow): Promise<SwitchOutcome | undefined> => {
      try {
        await steps();
        return { ok: true, how, title };
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        return undefined;
      }
    };
    // Caveat 6: an agent-host session switches INSIDE the open Chat view (no new editor beside it).
    const link = sessionLinkOf(rec.uri);
    if (opts.target === 'chat-view' && link && this.p.openLink) {
      const r = await tryCmd(async () => {
        if (!(await this.p.openLink!(link))) throw new Error('no opener took the session link');
      }, 'view');
      if (r) return this.seen(rec, r);
    }
    if (opts.target === 'chat-view' && known.has(CMD_EDITOR) && known.has(CMD_TO_VIEW)) {
      const r = await tryCmd(async () => {
        await this.p.exec(CMD_EDITOR, { resource });
        await this.p.sleep(150);
        await this.p.exec(CMD_TO_VIEW);
      }, 'view');
      if (r) return this.seen(rec, r);
    }
    // Already open (a tab with the title, or its Uri among the open tabs): focus it in place. Moving it is what the new-group command does.
    const isOpen = this.p.tabLabels().includes(title) || (this.p.openUris?.() ?? []).includes(rec.uri);
    if (isOpen) {
      const r = await tryCmd(() => this.p.focusOpen(resource), 'focus');
      if (r) return this.seen(rec, r);
      if (await this.p.activateTab(title).catch(() => false)) return this.seen(rec, { ok: true, how: 'tab', title });
    }
    if (known.has(CMD_SIDE)) {
      const r = await tryCmd(async () => void (await this.p.exec(CMD_SIDE, { resource })), 'command');
      if (r) return this.seen(rec, r);
    } else errors.push(`${CMD_SIDE} is not known to this VS Code`);
    const viaOpen = await tryCmd(() => this.p.openBeside(resource), 'open');
    if (viaOpen) return this.seen(rec, viaOpen);
    if (this.p.tabLabels().includes(title) && (await this.p.activateTab(title))) return this.seen(rec, { ok: true, how: 'tab', title });
    if (this.p.currentChatTitle() === title) return { ok: true, how: 'current', title };
    // Recorded but nothing worked. Never `newChat` (it would duplicate the chat in History): say so, offer History, report it.
    const message = `J.O.B.S could not switch to "${title}".`;
    this.p.report('chat-switch', errors.length ? 'every switch route failed' : 'no route');
    this.p.trace(`[jobs-chats] ${title}: ${errors.join(' | ') || 'no route'}`);
    const history = HISTORY_COMMANDS.find((c) => known.has(c));
    void this.p.toast(`${message} Find it in the chat History.`, ...(history ? ['Open History'] : [])).then((picked) => {
      if (picked === 'Open History' && history) void this.p.exec(history);
    });
    return { ok: false, how: 'failed', title, message };
  }

  private seen(rec: ChatRecord, out: SwitchOutcome): SwitchOutcome {
    this.store.put({ ...rec, lastSeen: Date.now() });
    return out;
  }

  /** A record that was proved dead (the user closed and deleted the chat) is dropped, so the next create starts fresh. */
  forget(title: string): void {
    this.store.remove(title);
    this.justCreated.delete(title);
  }

  /** the chat filed under `from` is now filed under `to` (ad-hoc work the person renamed). False when `from` has no chat or `to` has one. */
  rename(from: string, to: string): boolean {
    const rec = this.store.get(from);
    if (!rec || from === to || this.store.get(to)) return false;
    this.store.put({ ...rec, title: to });
    this.store.remove(from);
    const t = this.justCreated.get(from);
    this.justCreated.delete(from);
    if (t !== undefined) this.justCreated.set(to, t);
    return true;
  }
}
