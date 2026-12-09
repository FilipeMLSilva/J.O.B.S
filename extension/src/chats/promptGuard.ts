//what J.O.B.S sent into each chat, so the same request is never queued into a chat twice while its first send is unanswered, and
// nothing is sent into a chat that is waiting on the person's answer. Pure: the host reads the chat's activity (chatActivityVscode.ts).

import { createHash } from 'node:crypto';
import type { ChatActivity } from './chatActivity.js';

/** How long an identical request stays "already sent" when the chat's activity cannot be read. */
export const SAME_PROMPT_MS = 15 * 60_000;

const hashOf = (prompt: string): string => createHash('sha1').update(prompt.replace(/\s+/g, ' ').trim()).digest('hex');

const ago = (ms: number): string => (ms < 60_000 ? 'moments ago' : `${Math.round(ms / 60_000)} min ago`);

export class PromptGuard {
  private readonly sent = new Map<string, { hash: string; at: number }[]>();

  constructor(private readonly windowMs = SAME_PROMPT_MS) {}

  /**
   * Why `prompt` must not go into `chat` now (nothing is sent), or undefined when it may. `whileAsking: 'allow'`: a job the person dispatched may
   * queue behind the chat's open question (only a repeat is held); a prompt about the item's own stop or decision is held while the chat asks.
   */
  check(chat: string, prompt: string, now: number, activity?: ChatActivity, opts: { whileAsking?: 'hold' | 'allow' } = {}): string | undefined {
    if (activity?.kind === 'question' && opts.whileAsking !== 'allow') return `${chat} is waiting for your answer to its question. Answer it there first; nothing more was sent to it.`;
    const hash = hashOf(prompt);
    const had = (this.sent.get(chat) ?? []).filter((s) => now - s.at < this.windowMs).find((s) => s.hash === hash);
    if (!had) return undefined;
    // The chat finished a turn after the send: the request was answered, so asking again is a new request.
    if ((activity?.kind === 'idle' || activity?.kind === 'question') && activity.since > had.at) return undefined;
    return `The same request went to ${chat} ${ago(now - had.at)} and is not answered yet, so it was not sent again.`;
  }

  /** Records a send (the last few per chat). */
  note(chat: string, prompt: string, now: number): void {
    const list = (this.sent.get(chat) ?? []).filter((s) => now - s.at < this.windowMs);
    list.push({ hash: hashOf(prompt), at: now });
    this.sent.set(chat, list.slice(-8));
  }
}
