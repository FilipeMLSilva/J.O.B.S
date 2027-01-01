// The editor side of chatActivity.ts: the chat of a title (its recorded session), the Copilot session behind it, and the end of that
// session's event log, read again only when the file changed. Never imported by a test.

import { pace } from '../pace/shared.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { readChatSdkSession, sessionIdOf } from '../adhoc/workRepo.js';
import { chatActivityOf, type ChatActivity } from './chatActivity.js';
import { PromptGuard } from './promptGuard.js';
import { chatSwitcher } from './switchVscode.js';

const TAIL_BYTES = 512 * 1024;

let userData: string | undefined;
const sdkOf = new Map<string, string>();
const tails = new Map<string, { stamp: string; lines: string[] }>();
const last = new Map<string, ChatActivity | undefined>();

/** Where VS Code keeps its chat sessions (`<user data>/agentSessionData`): from the extension's global storage folder. */
export function initChatActivity(context: vscode.ExtensionContext): void {
  userData ??= path.dirname(path.dirname(path.dirname(context.globalStorageUri.fsPath)));
}

async function eventsFileOf(title: string): Promise<string | undefined> {
  const id = sessionIdOf(chatSwitcher()?.uriOf(title));
  if (!id || !userData) return undefined;
  let sdk = sdkOf.get(id);
  if (!sdk) {
    sdk = await readChatSdkSession(path.join(userData, 'agentSessionData', id, 'session.db'));
    if (!sdk) return undefined;
    sdkOf.set(id, sdk);
  }
  const home = process.env.COPILOT_HOME?.trim() || path.join(os.homedir(), '.copilot');
  return path.join(home, 'session-state', sdk, 'events.jsonl');
}

async function tailLines(file: string): Promise<string[] | undefined> {
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(file);
  } catch {
    return undefined;
  }
  const stamp = `${st.mtimeMs}:${st.size}`;
  const had = tails.get(file);
  if (had?.stamp === stamp) return had.lines;
  const fh = await fs.promises.open(file, 'r');
  try {
    const len = Math.min(TAIL_BYTES, st.size);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, st.size - len);
    const lines = buf.toString('utf8').split('\n');
    if (len < st.size) lines.shift(); // the first line is cut
    tails.set(file, { stamp, lines });
    return lines;
  } finally {
    await fh.close();
  }
}

const toldPace = new Map<string, number>();
/** A chat Copilot runs by itself met the model's limit. It is the limit of all of them, so nothing else is begun before it passes. Told once. */
function tellPace(title: string, since: number, until: number | undefined, now: number): void {
  if (toldPace.get(title) === since) return;
  toldPace.set(title, since);
  const left = (until ?? since + 60_000) - now;
  if (left > 0) pace().limited({ service: 'ai' }, until === undefined ? undefined : left);
}

/** What the chat of `title` is doing now (read from disk). Undefined: not a recorded agent chat, or nothing readable. Never throws. */
export async function readChatActivity(title: string, now = Date.now()): Promise<ChatActivity | undefined> {
  try {
    const file = await eventsFileOf(title);
    const lines = file ? await tailLines(file) : undefined;
    const out = lines ? chatActivityOf(lines, now) : undefined;
    if (out?.kind === 'idle' && out.limited) tellPace(title, out.since, out.limited.until, now);
    last.set(title, out);
    return out;
  } catch {
    return undefined;
  }
}

/** The last activity read for `title` (no disk read). */
export function chatActivityNow(title: string): ChatActivity | undefined {
  return last.get(title);
}

/** Reads the chats of `titles` again; true when one of them changed what it is doing. */
export async function sampleChatActivity(titles: Iterable<string>, now = Date.now()): Promise<boolean> {
  let changed = false;
  await Promise.all(
    [...new Set(titles)].map(async (t) => {
      const before = last.get(t);
      const after = await readChatActivity(t, now);
      if (before?.kind !== after?.kind || (before?.kind === 'question' && after?.kind === 'question' && before.text !== after.text)) changed = true;
    }),
  );
  return changed;
}

const guard = new PromptGuard();

/**
 * The one gate every J.O.B.S prompt into a chat passes. Undefined: send it (and call `notePromptSent` once it is sent). A string: why it was
 * not sent (the chat waits on the person's answer, or the same request is still unanswered there), to show the person.
 */
export async function admitPrompt(title: string, prompt: string, opts: { whileAsking?: 'hold' | 'allow' } = {}): Promise<string | undefined> {
  const now = Date.now();
  return guard.check(title, prompt, now, await readChatActivity(title, now), opts);
}

export function notePromptSent(title: string, prompt: string): void {
  guard.note(title, prompt, Date.now());
}
