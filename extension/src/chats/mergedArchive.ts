// A ticket that was being reviewed is merged: its review chat (`Review - KEY`) is archived by itself and one notification says so.
// "Merged" is the feed's merged event for a pull request of the ticket while none of the ticket's pull requests is still open (a ticket with
// several pull requests is merged when the last one is). A chat the person already archived, or one J.O.B.S never opened, is left alone.
// vscode-free: the editor side (chats/switchVscode.ts) gives the ports.

import { ticketKeyOfPr } from '../viewers/prActions.js';

/** A pull request as the feed's snapshot has it (`inbox/feedTypes.ts PrSnap`, the fields used). */
export interface SnapPr {
  key: string;
  title: string;
  headRef?: string;
  state: 'open' | 'closed' | 'merged';
}

/** A feed event (`inbox/feedTypes.ts FeedEvent`, the fields used). */
export interface SnapEvent {
  kind: 'pr' | 'ticket';
  item: string;
  type: string;
  title: string;
}

export interface MergedArchivePorts {
  /** The review chat's title for a ticket key (`Review - KEY`, handoff/chat.ts `chatTitle`). */
  chatTitle(key: string): string;
  /** The session of the chat titled so, when J.O.B.S recorded one. */
  chatUri(title: string): string | undefined;
  /** The session recorded on the ticket's review handoff (chats/sessionIdentity.ts). Used first; the title's record is the fallback. */
  sessionUri?(key: string, title: string): string | undefined;
  /** Whether VS Code lists that session as archived now (undefined: not listed). */
  archived(uri: string): Promise<boolean | undefined>;
  /** Archives the session; false when VS Code could not. */
  archive(uri: string): Promise<boolean>;
  /** The review of KEY is over (its row leaves the cockpit's Running / Needs you). */
  closeReview(key: string): void;
  notify(n: { key: string; chat: string; archived: boolean }): void;
  trace(line: string): void;
}

// The same reading of the key as the review's dispatch (`Review - KEY` is named with it), so the chat found is the review's own.
const keyOf = (p: Pick<SnapPr, 'title' | 'headRef'>): string | undefined => ticketKeyOfPr(p.title, p.headRef ?? '')?.toUpperCase();

/** The ticket keys a batch of events finished: a pull request of the key was merged, and none of the key's pull requests is open any more. */
export function mergedTickets(events: readonly SnapEvent[], prs: readonly SnapPr[]): string[] {
  const out = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'pr' || e.type !== 'merged') continue;
    const snap = prs.find((p) => p.key === e.item);
    const key = keyOf({ title: snap?.title ?? e.title, ...(snap?.headRef ? { headRef: snap.headRef } : {}) });
    if (!key) continue;
    if (prs.some((p) => p.state === 'open' && keyOf(p) === key)) continue;
    out.add(key);
  }
  return [...out];
}

export class MergedReviewArchiver {
  private readonly done = new Set<string>();

  constructor(private readonly p: MergedArchivePorts) {}

  /** One feed poll's new events. Never throws. */
  async onEvents(events: readonly SnapEvent[], prs: readonly SnapPr[]): Promise<string[]> {
    const archived: string[] = [];
    for (const key of mergedTickets(events, prs)) {
      if (this.done.has(key)) continue;
      const chat = this.p.chatTitle(key);
      const uri = this.p.sessionUri?.(key, chat) ?? this.p.chatUri(chat);
      if (!uri) continue;
      try {
        if ((await this.p.archived(uri)) === true) continue;
        this.done.add(key);
        const ok = await this.p.archive(uri);
        this.p.closeReview(key);
        this.p.notify({ key, chat, archived: ok });
        this.p.trace(`[jobs-chats] ${key} was merged: ${ok ? `its review chat ${chat} was archived` : `its review chat ${chat} could not be archived`}`);
        if (ok) archived.push(key);
      } catch (err) {
        this.p.trace(`[jobs-chats] ${key} was merged, but its review chat could not be archived: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return archived;
  }
}
