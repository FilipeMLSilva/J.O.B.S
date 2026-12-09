// The chat of a ticket draft. It reuses what Dev's ad-hoc chats already do and does not add a second way to name a chat: the ChatSwitcher creates a chat once
// (`create`: newChat, then Copilot's own `/rename <name>` sent as a chat message, then the first message) and relinks its record when the name changes. A draft's chat is
// "Creating - Ticket #n"; once the ticket exists in Jira it is renamed "PO - <KEY>" the same way. No `vscode` here: the editor side hands in `exec`, so tests use fakes.

import { PO_AGENT } from '../../chats/agents.js';
import type { ChatSwitcher } from '../../chats/switch.js';
import { createdTitle, creatingTitle, DRAFT_NUMBER_RE } from '../tracker/creations.js';

const BATCH_NUMBER_RE = /^Batch #\d+$/;

export interface DraftChatDeps {
  switcher: Pick<ChatSwitcher, 'focus' | 'rename'>;
  exec(command: string, ...args: unknown[]): Promise<unknown>;
  sleep(ms: number): Promise<void>;
  target(): 'chat-view' | 'side-editor';
  trace(line: string): void;
}

const CHAT_OPEN = 'workbench.action.chat.open';

/** The first message of a new chat: where the work stands, and that the words of the intent are the person's. */
export function firstMessage(key: string): string {
  if (BATCH_NUMBER_RE.test(key)) {
    return `I am creating ${key} with J.O.B.S (PO mode): several tickets from a list I pasted. First call the jobs_poFocus tool for ${key} to see where it stands. Then ask me the questions it lists: the type once for all, and each question that fits several tickets once, with the tickets it applies to. Use my own words for every answer; do not write them for me.`;
  }
  return DRAFT_NUMBER_RE.test(key)
    ? `I am creating ${key} with J.O.B.S (PO mode). First call the jobs_poFocus tool for ${key} to see where it stands. Then ask me for What and Why, one question at a time, in my own words; do not write them for me.`
    : `I am working on ${key} with J.O.B.S (PO mode). First call the jobs_poFocus tool for ${key} to see where it stands.`;
}

/** Opens the item's chat, or switches to it; it is created ONCE ("Creating - Ticket #n" / "PO - KEY"), never twice. Answers the chat's title. Throws, in words, when no chat could be opened. */
export async function openItemChat(key: string, d: DraftChatDeps, count?: number): Promise<string> {
  // a batch's chat is "Creating - Batch #3 (12)" (its line count), a ticket's "Creating - Ticket #7"
  const title = BATCH_NUMBER_RE.test(key) ? creatingTitle(key, count) : DRAFT_NUMBER_RE.test(key) ? creatingTitle(key) : createdTitle(key);
  const out = await d.switcher.focus(title, {
    target: d.target(),
    create: async () => {
      await d.exec('workbench.action.chat.newChat');
      await d.sleep(300);
      try {
        await d.exec(CHAT_OPEN, { query: `/rename ${title}` });
        await d.sleep(400);
      } catch {
        // an unnamed chat still works; only its History title differs
      }
      await d.exec(CHAT_OPEN, { mode: PO_AGENT, query: firstMessage(key), isPartialQuery: false });
    },
  });
  if (!out.ok) throw new Error(`The chat "${title}" could not be opened${out.message ? `: ${out.message}` : ''}.`);
  return title;
}

export interface RenameOutcome {
  renamed: boolean;
  /** In words, when the rename did not happen although a chat exists. */
  note?: string;
}

/**
 * After Create succeeded: the draft's chat becomes "PO - <KEY>". Only an existing chat is renamed (none is made for it): switch to it, send `/rename`, relink the record.
 * A `/rename` that fails changes nothing else: the ticket stays created, and the note says the chat kept its name.
 */
export async function renameDraftChat(draftNo: string, key: string, d: DraftChatDeps): Promise<RenameOutcome> {
  const from = creatingTitle(draftNo);
  const to = createdTitle(key);
  const out = await d.switcher.focus(from, { focusOnly: true, target: d.target() }).catch(() => undefined);
  if (!out?.ok) return { renamed: false };
  try {
    await d.exec(CHAT_OPEN, { query: `/rename ${to}` });
    await d.sleep(400);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    d.trace(`[jobs-chats] ${from}: could not rename the chat to ${to} - ${why}`);
    return { renamed: false, note: `The chat could not be renamed to "${to}" (${why}); it keeps the name "${from}". The ticket is created.` };
  }
  d.switcher.rename(from, to);
  return { renamed: true };
}
