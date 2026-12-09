// the compaction commands (Compact now, Stay here / Not now, Undo) act on the CHAT THAT DREW THE BUTTON. Every button carries the key of its chat in its
// arguments (`chat`); this resolves it to that chat's own compactor. No key (the palette, an older link) is the window's base session, as before. A key that no longer resolves
// (a closed chat) is refused in words and touches nothing: it is never answered by the base session. vscode-free.

import type { Compactor } from './compaction.js';

export type ResolvedCompactor = { ok: true; compactor: Compactor } | { ok: false; message: string };

export const chatOf = (arg: unknown): string | undefined => {
  const c = arg && typeof arg === 'object' ? (arg as { chat?: unknown }).chat : undefined;
  return typeof c === 'string' && c ? c : undefined;
};

export function resolveCompactor(base: Compactor, byChat: ReadonlyMap<string, Compactor>, arg: unknown): ResolvedCompactor {
  const chat = chatOf(arg);
  if (chat === undefined) return { ok: true, compactor: base };
  const found = byChat.get(chat);
  return found ? { ok: true, compactor: found } : { ok: false, message: 'That chat is closed; nothing was compacted.' };
}
