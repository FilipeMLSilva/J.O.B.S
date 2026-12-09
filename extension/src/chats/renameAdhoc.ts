// renaming ad-hoc work from the cockpit (a click on its title). One name is used everywhere for ad-hoc work (adhocNames.ts), so a
// rename moves all of it together: the work ledger's row (the queue and the focus show it), the chat switcher's link (a click still finds the
// chat), the name map (the chat's next turn keeps the new name instead of taking back the old one), and the chat's own title in VS Code. The
// first three are J.O.B.S's own and always change together; the chat's title is VS Code's, and when it cannot be changed the rest still holds
// and the person is told. `vscode`-free: every part is a port.

import { cleanAdhocName } from './adhocNames.js';

export interface RenameAdhocPorts {
  /** The ad-hoc row: its chat name, and whether it is still open ad-hoc work (not promoted, not finished). */
  record(id: string): { chat?: string; open: boolean } | undefined;
  renameRecord(id: string, name: string): boolean;
  /** The name map: every chat filed under `from` takes `to`. */
  renameNames(from: string, to: string): number;
  /** The chat switcher. */
  chatOf(title: string): string | undefined;
  relink(from: string, to: string): boolean;
  /** A title of another kind of chat (`Dev - ABC-1`, the Setup chat). */
  isReserved(name: string): boolean;
  /**
   * Retitles the chat session in VS Code; false when it could not. absent in the cockpit. VS Code renames a Copilot CLI session only through
   * its own box (`agentSession.rename` always asks again), so the name typed in the cockpit was confirmed twice; now it is final as typed.
   */
  retitleChat?(uri: string, name: string): Promise<boolean>;
}

export type RenameAdhocOutcome = { ok: true; name: string; chat: 'asked' | 'not-renamed' | 'no-chat' | 'kept'; message: string } | { ok: false; message: string };

export async function renameAdhoc(p: RenameAdhocPorts, id: string, raw: string): Promise<RenameAdhocOutcome> {
  const rec = p.record(id);
  if (!rec || !rec.open || !rec.chat) return { ok: false, message: 'Only open ad-hoc work can be renamed; a ticket keeps its own title.' };
  const from = rec.chat;
  const checked = cleanAdhocName(raw, { isReserved: p.isReserved, taken: (n) => n !== from && p.chatOf(n) !== undefined });
  if ('error' in checked) return { ok: false, message: checked.error };
  const to = checked.name;
  if (to === from) return { ok: true, name: to, chat: 'no-chat', message: `It is already called "${to}".` };
  const uri = p.chatOf(from);
  p.renameNames(from, to);
  if (uri) p.relink(from, to);
  p.renameRecord(id, to);
  if (!uri) return { ok: true, name: to, chat: 'no-chat', message: `Renamed to "${to}". It has no chat recorded yet, so only the cockpit changed.` };
  if (!p.retitleChat) return { ok: true, name: to, chat: 'kept', message: `Renamed to "${to}". A click on it still opens its chat; the chat's own title in VS Code is left as it was.` };
  // VS Code's rename box resolves the same way whether the person confirmed it or not: the message says what was asked, not what was done.
  const asked = await p.retitleChat(uri, to).catch(() => false);
  return asked
    ? { ok: true, name: to, chat: 'asked', message: `Renamed to "${to}". The chat takes the name you confirmed in VS Code's box.` }
    : { ok: true, name: to, chat: 'not-renamed', message: `Renamed to "${to}" in J.O.B.S. VS Code could not rename the chat itself: rename it from the chat's title (Rename...) if you want them to match.` };
}

/**
 * The chat's session as VS Code's own "Rename..." action (`agentSession.rename`) takes it, so its box opens filled with the new name: a Copilot
 * CLI session (`agent-host-...`) is renamed by its provider, a local one by its title. VS Code always asks; the person confirms with Enter.
 * VS Code's action takes a plain object as the session (VS Code 1.142); like `sessionUriOf`, this leans on an implementation detail.
 */
export function renameSessionArg(uri: unknown, scheme: string, name: string): { resource: unknown; label: string; providerType: string } {
  return { resource: uri, label: name, providerType: scheme.startsWith('agent-host-') ? scheme : 'local' };
}
