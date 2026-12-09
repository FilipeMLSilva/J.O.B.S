// Stage H1: notifications. The shapes and ports of the toast service, the bell and its history. Free of `vscode`.
//

import type { EventType, FeedEvent, Tone } from '../inbox/feedTypes.js';
import type { ExecMode } from '../wizard/types.js';

/** What a notification is about. Inbox events use their own type; the rest are raised by J.O.B.S itself. */
export type NotifyType = EventType | 'completion' | 'followup' | 'autonomous' | 'run_stopped';

/** Every type with a per-type toggle (`jobs.notify.types.<type>`), in the order the Settings page lists them. */
export const NOTIFY_TYPES: readonly NotifyType[] = [
  'review_requested',
  'changes_requested',
  'approved',
  'comment_addressed',
  'new_comment',
  'mentioned',
  'new_commits',
  'ci_failed',
  'ci_passed',
  'merged',
  'closed',
  'assigned',
  'status_changed',
  'ticket_added',
  'completion',
  'run_stopped',
  'followup',
  'autonomous',
];

export type ToneGroup = 'needs_you' | 'updates';
export const TONE_GROUPS: readonly ToneGroup[] = ['needs_you', 'updates'];
export const TONE_GROUP_LABEL: Readonly<Record<ToneGroup, string>> = { needs_you: 'Needs you', updates: 'Updates' };

/** Whether J.O.B.S did this itself under `jobs.autonomous`: it sits under Updates with an "autonomous" tag, and `autonomousHistoryOnly` decides whether it toasts. */
export function isAutonomousEntry(e: { type: NotifyType; autonomous?: boolean | undefined }): boolean {
  return e.autonomous === true || e.type === 'autonomous';
}

/** The kinds that need the person. Everything else is an update (what J.O.B.S did on its own included). */
export const NEEDS_YOU_TYPES: ReadonlySet<NotifyType> = new Set<NotifyType>(['review_requested', 'changes_requested', 'ci_failed', 'mentioned', 'completion', 'run_stopped']);

/**
 * Which group an entry belongs to. An entry that merged several kinds is Needs you when any of them is. A follow-up that failed or waits for an
 * approval ("did not finish", "draft ready: approve to post") is raised with the needs_you tone and stays Needs you: it is the person's turn.
 */
export function toneGroupOf(e: { type: NotifyType; types?: readonly NotifyType[]; tone: string; autonomous?: boolean | undefined }): ToneGroup {
  if (isAutonomousEntry(e)) return 'updates';
  const kinds = e.types && e.types.length > 0 ? e.types : [e.type];
  // An ITSM ticket whose SLA turned red is raised as a status change with the needs_you tone: it is the person's turn, so it toasts like the rest of Needs you.
  if (kinds.some((t) => NEEDS_YOU_TYPES.has(t)) || (kinds.includes('followup') && e.tone === 'needs_you') || (kinds.includes('status_changed') && e.tone === 'needs_you')) return 'needs_you';
  return 'updates';
}

/** Opens a viewer (or any command) focused on one item. */
export interface NotifyTarget {
  command: string;
  args: unknown;
  /** `pr` or `ticket` for an item the Inbox follows; `pipeline` for a run; `setup` for a Setup decision. */
  kind: 'pr' | 'ticket' | 'pipeline' | 'setup';
  /** `host/owner/name#12`, `ABC-101`, ... */
  item: string;
}

/**
 * A quick action: a button on the toast that runs in the background (fire and forget). `followUp` says which toast
 * arrives when the command returns.
 */
export interface NotifyAction {
  id: string;
  label: string;
  command: string;
  args: unknown;
  /** Quick actions run in the background; `false` only for a plain "open" button. */
  background: boolean;
  /** The toast that follows when the background work finishes. `autonomous` is read when it finishes. */
  followUp?: { normal: string; autonomous: string };
}

export interface NotifyEntry {
  id: string;
  /** First event of the entry (ms). Coalesced later events keep this and move `lastAt`. */
  at: number;
  lastAt: number;
  type: NotifyType;
  /** Every type merged into this entry, most important first. */
  types: NotifyType[];
  tone: Tone;
  /** What the toast and the history row say. */
  text: string;
  /** One line per merged event, oldest first. */
  lines: string[];
  /** When each line arrived (ms), parallel to `lines`; absent on entries written by an older build. */
  lineAts?: number[];
  /** How many events were merged. */
  count: number;
  /** Which PR or ticket this is about; the coalescing key. Empty when it is about neither. */
  item: string;
  title: string;
  target?: NotifyTarget;
  actions: NotifyAction[];
  read: boolean;
  /** Set when J.O.B.S did this itself under `jobs.autonomous`. Shown as "autonomous" in the history. */
  autonomous?: boolean;
  /** A new ticket in the backlog (backlog refine-first): the entry carries the "Refine in PO mode" quick action. */
  backlog?: boolean;
  /** What the item was when this was raised (a PR's state, a ticket's status), to tell a replay it changed. */
  seen?: string;
  /** Which mode this belongs to (absent = dev, what every earlier build raised). Dev and PO are independent: an entry of the mode you are not in is held. */
  mode?: ExecMode;
}

export interface NotifySettings {
  /** `jobs.notify.toastNeedsYou` (default true): a Needs you notification toasts. (The 2.1 `jobs.notify.toasts` = false is read as this one off.) */
  toastNeedsYou: boolean;
  /** `jobs.notify.updatesTrayOnly` (default true): updates reach the tray silently. Off: they toast too. */
  updatesTrayOnly: boolean;
  /** `jobs.notify.autonomousHistoryOnly` (default true): what J.O.B.S did on its own is history only. Off: it toasts too. */
  autonomousHistoryOnly: boolean;
  /** `jobs.notify.holdWhileFocused` (default true): no toast while the cockpit panel is visible and focused; the bell and the row dot are enough. */
  holdWhileFocused: boolean;
  /** `jobs.inbox.sound` (default true): a soft tone with a toast. */
  chime: boolean;
  /** `jobs.notify.chimeWhileFocused` (default false): the tone still plays when a toast is held back because the cockpit is focused. */
  chimeWhileFocused: boolean;
  /** `jobs.notify.types.<type>`: absent means on. Off: that kind is not raised at all (not a toast, not in the tray). */
  types: Partial<Record<NotifyType, boolean>>;
  /** `jobs.notify.coalesceSeconds` (default 60). */
  coalesceSeconds: number;
  /** `jobs.notify.historyMax` (default 500). */
  historyMax: number;
  /** `jobs.notify.historyDays` (default 30). */
  historyDays: number;
}

export const DEFAULT_NOTIFY_SETTINGS: NotifySettings = {
  toastNeedsYou: true,
  updatesTrayOnly: true,
  autonomousHistoryOnly: true,
  holdWhileFocused: true,
  chime: true,
  chimeWhileFocused: false,
  types: {},
  coalesceSeconds: 60,
  historyMax: 500,
  historyDays: 30,
};

/** A toast, ready to show. The host decides how it looks; `buttons` carry the action ids (`open` is the entry's target). */
export interface Toast {
  entryId: string;
  text: string;
  tone: Tone;
  buttons: { id: string; label: string }[];
}

/** Shows a toast and returns at once. The host reports a click through `NotifyService.activate`. */
export interface ToastPort {
  show(toast: Toast): void;
}

export interface HistoryStorePort {
  load(): Promise<NotifyEntry[]>;
  save(entries: NotifyEntry[]): Promise<void>;
}

export interface CommandPort {
  /** Whether a command is registered yet (the viewers of H2 may not be). */
  has(command: string): Promise<boolean>;
  run(command: string, args: unknown): Promise<unknown>;
}

/** What an item is now, to tell a replayed entry that it changed. */
export interface ItemState {
  /** `open` / `merged` / `closed` for a PR; the Jira status for a ticket. */
  state: string;
  /** False when quick actions no longer make sense. */
  live: boolean;
}

export type ItemStatePort = (kind: 'pr' | 'ticket', item: string) => ItemState | undefined;

export interface TimerHandle {
  cancel(): void;
}

export interface NotifyDeps {
  toasts: ToastPort;
  history: HistoryStorePort;
  commands: CommandPort;
  settings: () => NotifySettings;
  now: () => number;
  /** A timer that does not keep the process alive. */
  schedule: (ms: number, fn: () => void) => TimerHandle;
  /** Whether `jobs.autonomous` is on right now, read when a follow-up toast is chosen. */
  autonomous: () => boolean;
  /** Where the person is looking now: this window has focus, and the cockpit panel is visible and focused. Absent: neither. */
  focus?: () => { window: boolean; cockpit: boolean };
  /** Plays the soft tone for a toast ("needs_you" or "good_news"). Fire and forget; absent: silence. */
  chime?: (chime: 'needs_you' | 'good_news') => void;
  itemState?: ItemStatePort;
  /** The mode the person is in. Absent: modes do not matter (every entry shows, as before). Present: an entry of the other mode makes no toast and no entry in the bell; it is counted (`countFor`). */
  activeMode?: () => ExecMode | undefined;
  /** Tells the user a command is not there yet. */
  notAvailable: (message: string) => void;
  /** The bell changed (count or list). */
  onChange?: () => void;
  log?: (message: string) => void;
}

export type { FeedEvent, Tone };
