//

import { resilience } from '../resilience/report.js';
import { tunable } from '../resilience/tunables.js';
import { firstJsonObject } from '../viewers/modelAsk.js';
import type { RoleAsk } from '../models/ask.js';
import type { MasterMode, TurnLogEntry } from './types.js';

export interface TopicInput {
  prompt: string;
  /** The ticket the conversation was last about. */
  lastTicket?: string;
  /** The master's mode before this turn, and the mode now. */
  modeBefore?: MasterMode;
  mode?: string;
  /** The repo or file area the conversation was last in. */
  territory?: string;
  /** The role (`dev`, `review`, `po`) this turn works in, and the one before, when they are known apart from the master's mode (a handoff). */
  role?: string;
  roleBefore?: string;
  /** The ticket key ad-hoc work was just promoted to, or linked with. */
  adhocLinked?: string;
}

export interface TopicVerdict {
  /** `yes`: a strong signal. `unsure`: only weak ones, so the tie-breaker may be asked. `no`: nothing points to a new topic. */
  shift: 'yes' | 'no' | 'unsure';
  /** Plain reasons, for the proposal text and the learned features. */
  reasons: string[];
  /** The ticket key and territory this prompt is about, to remember for the next comparison. */
  ticket?: string;
  territory?: string;
}

const TICKET = /\b[A-Z][A-Z0-9]+-\d+\b/;
const REPO = /\b([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)(?:#\d+)?\b(?!\.\w{1,6}\b)/;
const URL_LIKE = /[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const FILE = /(?:^|[\s"'`(])((?:[\w.-]+\/)+[\w.-]+\.\w{1,6})\b/;

/** "new topic", "now let's ...", "let's move on", "switching to": a person saying so. */
const STRONG_PHRASE = /\b(new topic|different topic|another topic|change of subject|unrelated question|now let'?s|let'?s move on|moving on|switching to|switch to)\b/i;
/** "next", "by the way", "also": often a new topic, often not. */
const WEAK_PHRASE = /^\s*(next\b|by the way\b|another thing\b|separate question\b|on another note\b|also\b)/i;

/** The repo (`owner/name`) or the first two directories of a file path the prompt names, or undefined. */
export function territoryOf(prompt: string): string | undefined {
  // A link is not a work area: `https://example.test/path` would otherwise read as the repo `example.test/path`.
  const text = prompt.replace(URL_LIKE, ' ');
  const file = FILE.exec(text)?.[1];
  if (file) {
    const dirs = file.split('/').slice(0, -1);
    return dirs.slice(0, 2).join('/');
  }
  const repo = REPO.exec(text)?.[1];
  return repo && repo.includes('/') ? repo : undefined;
}

const ROLE_LABEL: Record<string, string> = { dev: 'Dev', review: 'Review', po: 'PO' };

export function detectTopic(i: TopicInput): TopicVerdict {
  const strong: string[] = [];
  const weak: string[] = [];
  const ticket = TICKET.exec(i.prompt)?.[0];
  if (ticket && i.lastTicket && ticket !== i.lastTicket) strong.push(`ticket key changed from ${i.lastTicket} to ${ticket}`);
  const mode = i.mode === 'dev' || i.mode === 'po' ? i.mode : undefined;
  if (mode && i.modeBefore && mode !== i.modeBefore) strong.push(`mode switched from ${i.modeBefore === 'po' ? 'PO' : 'Dev'} to ${mode === 'po' ? 'PO' : 'Dev'}`);
  const role = i.role && ROLE_LABEL[i.role] ? i.role : undefined;
  if (role && i.roleBefore && ROLE_LABEL[i.roleBefore] && role !== i.roleBefore) strong.push(`role switched from ${ROLE_LABEL[i.roleBefore]} to ${ROLE_LABEL[role]}`);
  if (i.adhocLinked) strong.push(`ad-hoc work was linked with ${i.adhocLinked}`);
  const territory = territoryOf(i.prompt);
  // A different repo or folder is only a hint: the same work often spans both. Weak, so the light model breaks the tie.
  if (territory && i.territory && territory !== i.territory) weak.push(`work moved from ${i.territory} to ${territory}`);
  const long = i.prompt.trim().length >= tunable('context.topic.minPromptChars');
  if (long && STRONG_PHRASE.test(i.prompt)) strong.push(`you said so ("${STRONG_PHRASE.exec(i.prompt)![0].toLowerCase()}")`);
  else if (long && WEAK_PHRASE.test(i.prompt)) weak.push(`the message opens with "${WEAK_PHRASE.exec(i.prompt)![1]!.toLowerCase()}"`);
  return {
    shift: strong.length ? 'yes' : weak.length ? 'unsure' : 'no',
    reasons: [...strong, ...weak],
    ...(ticket ? { ticket } : {}),
    ...(territory ? { territory } : {}),
  };
}

const oneLine = (s: string, max: number): string => s.replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * The light model's yes or no, used only when the signals are weak. `undefined` when it cannot answer (the deterministic answer, no
 * shift, stands) and a breakage report says why: a skipped pre-screen is a fallback (the design notes).
 */
export async function tieBreak(ask: RoleAsk, recent: readonly TurnLogEntry[], prompt: string): Promise<boolean | undefined> {
  const recentBlock = recent
    .slice(-4)
    .map((t) => `${t.role}: ${oneLine(t.text, 300)}`)
    .join('\n');
  try {
    const a = await ask.ask('topic-tiebreak', { RECENT_BLOCK: recentBlock || '(nothing yet)', NEW_BLOCK: oneLine(prompt, 600) }, { maxValueChars: 1500 });
    if (!a.ok) {
      resilience.report({ kind: 'prescreen_skipped', outcome: 'fell-back', attempts: 1, via: 'skip', stage: 'topic-tiebreak', sample: `${a.status}: ${a.message}` });
      return undefined;
    }
    const parsed = firstJsonObject(a.text) as { shift?: unknown } | undefined;
    if (typeof parsed?.shift === 'boolean') return parsed.shift;
    resilience.report({ kind: 'prescreen_skipped', outcome: 'fell-back', attempts: 1, via: 'skip', stage: 'topic-tiebreak', sample: 'the answer was not the JSON the prompt asks for' });
    return undefined;
  } catch (err) {
    resilience.report({ kind: 'prescreen_skipped', outcome: 'fell-back', attempts: 1, via: 'skip', stage: 'topic-tiebreak', sample: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}
