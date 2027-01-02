// What a chat is doing NOW,
// read from the end of its Copilot session's event log (`session-state/<sdk id>/events.jsonl`). A question the agent put to the person (ask_user, or a
// tool approval the host did not grant on its own) is `question`; a turn that ended with a plain answer (or a session that ended) is `idle`;
// anything else is `working`. Pure: the host reads the file (chatActivityVscode.ts).

import { aiLimit } from '../pace/ai.js';

export type ChatActivity =
  | { kind: 'question'; text: string; since: number }
  /** `limited`: it ended because the model said to slow down; it may go on `until` then. */
  | { kind: 'idle'; since: number; limited?: { until?: number } }
  | { kind: 'working'; since: number };

/** A tool approval still open after this long is the person's to give (the host's own policy answers within a second). */
export const PERMISSION_WAIT_MS = 8_000;

interface Ev {
  type?: unknown;
  timestamp?: unknown;
  data?: Record<string, unknown>;
}

const at = (e: Ev): number => (typeof e.timestamp === 'string' ? Date.parse(e.timestamp) || 0 : 0);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The chat's state from the lines of its event log (the tail is enough: an open question is near the end). Undefined: nothing readable. */
export function chatActivityOf(lines: Iterable<string>, now: number, permissionMs = PERMISSION_WAIT_MS): ChatActivity | undefined {
  const asks = new Map<string, { text: string; at: number }>();
  const perms = new Map<string, { text: string; at: number }>();
  let state: ChatActivity | undefined;
  let lastHadTools = false;
  let lastText = '';
  for (const line of lines) {
    if (!line.startsWith('{"type":"') || line.startsWith('{"type":"hook.') || line.startsWith('{"type":"model.')) continue;
    let e: Ev;
    try {
      e = JSON.parse(line) as Ev;
    } catch {
      continue; // a torn line (the session is being written)
    }
    const d = e.data ?? {};
    const t = at(e);
    switch (e.type) {
      case 'user.message':
      case 'assistant.turn_start':
        state = { kind: 'working', since: t };
        break;
      case 'assistant.message':
        lastHadTools = Array.isArray(d.toolRequests) && d.toolRequests.length > 0;
        lastText = str(d.content);
        break;
      case 'assistant.turn_end': {
        // A turn that ends on a question in plain words waits on the person too
        const q = lastHadTools ? undefined : endingQuestion(lastText);
        state = lastHadTools ? { kind: 'working', since: t } : q ? { kind: 'question', text: q, since: t } : { kind: 'idle', since: t };
        break;
      }
      case 'session.shutdown':
        // closing the session after a limit does not take the reason away
        state = { kind: 'idle', since: t, ...(state?.kind === 'idle' && state.limited ? { limited: state.limited } : {}) };
        asks.clear();
        perms.clear();
        break;
      case 'session.error': {
        const lim = aiLimit(new Error(`${str(d.errorType)} ${str(d.message)}`));
        state = { kind: 'idle', since: t, ...(lim ? { limited: lim.waitMs === undefined ? {} : { until: t + lim.waitMs } } : {}) };
        asks.clear();
        perms.clear();
        break;
      }
      case 'tool.execution_start':
        if (d.toolName === 'ask_user') {
          const args = (d.arguments ?? {}) as Record<string, unknown>;
          asks.set(str(d.toolCallId), { text: str(args.message) || str(args.question) || 'a question', at: t });
        }
        break;
      case 'human_response.recorded':
      case 'tool.execution_complete':
        asks.delete(str(d.toolCallId));
        break;
      case 'permission.requested': {
        const req = (d.permissionRequest ?? {}) as Record<string, unknown>;
        perms.set(str(d.requestId), { text: `may it use ${str(req.toolName) || str(req.kind) || 'a tool'}?`, at: t });
        break;
      }
      case 'permission.completed':
        perms.delete(str(d.requestId));
        break;
    }
  }
  const ask = [...asks.values()].pop();
  if (ask) return { kind: 'question', text: ask.text, since: ask.at };
  const perm = [...perms.values()].filter((p) => now - p.at >= permissionMs).pop();
  if (perm) return { kind: 'question', text: `The chat asks for your approval: ${perm.text}`, since: perm.at };
  return state;
}

/** The first sentence of a question, short enough for a row's reason. */
export function questionLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const first = /^(.+?[.?!])(\s|$)/.exec(flat)?.[1] ?? flat;
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

/**
 * The question a chat's last answer ends on, when it ends on one: the last sentence of its last paragraph ends with "?" (code blocks and quotes
 * left out). Undefined: the answer ends on a statement. A question in the middle of an answer is not its ending.
 */
export function endingQuestion(text: string): string | undefined {
  const prose = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, (m) => m.slice(1, -1));
  const paragraphs = prose.split(/\n\s*\n/).map((p) => p.replace(/^\s*(?:[-*>]|\d+\.)\s+/gm, '').replace(/[*_]{1,2}/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const last = paragraphs.pop();
  if (!last || !/\?\s*$/.test(last)) return undefined;
  const sentences = last.match(/[^.!?]+[.!?]+/g) ?? [last];
  const q = sentences.filter((x) => x.trim().endsWith('?')).pop()?.trim();
  return q && q.length > 3 ? q : undefined;
}
