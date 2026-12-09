// What the PO can do with a tracker item, as DATA the cockpit (S1) renders as buttons: `optionsFor(item)`. The list depends on the item's
// kind; an option that is a registry action names it (`action`), so the button and the chat tool are the same entry; a decision's own choices are
// listed first as `choice`s (radio buttons, or checkboxes when the decision is multi). `openInJira` is never offered for an item with no Jira key
// (a draft that is not created yet is "Ticket #7" / "Batch #3"). The switch is exhaustive: a new kind without options is a compile error. Free of `vscode`.

import type { DecisionOption } from '../../queue/states.js';
import type { PoActionId } from '../actions/types.js';
import { DRAFT_NUMBER_RE } from './creations.js';
import type { TrackerItem } from './types.js';

export type PoOptionId =
  | 'createAll'
  | 'createSelected'
  | 'createDraft'
  | 'openInChat'
  | 'openInJira'
  | 'quickReply'
  | 'acknowledge-up'
  | 'acknowledge-down'
  | 'keepChange'
  | 'revertChange'
  | 'tagRefineByDevs'
  | 'moveTo'
  | 'openBlocker'
  | 'answerNow'
  | 'stop'
  | 'runResearch'
  | 'leaveIt'
  | 'markReady'
  | `choice:${string}`;

export interface PoOption {
  id: PoOptionId;
  label: string;
  /** The registry action this button runs; absent for what a later stage builds (`answerNow` / `stop`, S5) and for a decision's own choices. */
  action?: PoActionId;
  /** The fixed parameters the action takes besides the key (`reaction: 'up'`). */
  params?: Record<string, unknown>;
  /** A decision's choice. */
  choice?: DecisionOption;
  /** Needs the person's consent (a write to Jira). */
  writes?: boolean;
  /** A checkbox among several, not one of a single choice. */
  multi?: boolean;
  /** The button needs the person to tick items first (the cockpit sends them as `itemIds`). */
  needsSelection?: boolean;
  /** Built in a later stage; the cockpit draws it disabled until then. */
  builtIn?: 'S4' | 'S5';
}

const JIRA_KEY = /^[A-Z][A-Z0-9_]*-\d{1,9}$/;

/** The item's key is a real Jira key (not a draft number). */
export const hasJiraKey = (item: Pick<TrackerItem, 'key'>): boolean => JIRA_KEY.test(item.key) && !DRAFT_NUMBER_RE.test(item.key);

const chat: PoOption = { id: 'openInChat', label: 'Open in chat', action: 'openInChat' };
const jira: PoOption = { id: 'openInJira', label: 'Open in Jira', action: 'openInJira' };
const reply: PoOption = { id: 'quickReply', label: 'Quick reply', action: 'quickReply', writes: true };
const up: PoOption = { id: 'acknowledge-up', label: 'Thumbs up', action: 'acknowledge', params: { reaction: 'up' } };
const down: PoOption = { id: 'acknowledge-down', label: 'Thumbs down', action: 'acknowledge', params: { reaction: 'down' } };
/** The person leaves it as it is: it leaves Needs you, and only something new brings it back (local, nothing written to Jira). */
const leave: PoOption = { id: 'leaveIt', label: 'Leave it', action: 'leaveIt' };
/** The Needs you reasons Leave it may quiet: what Jira says of a ticket (a draft, a decision or a question with choices is answered instead). */
const LEAVABLE: ReadonlySet<string> = new Set(['pending', 'blocked', 'moved-back', 'developer-question', 'priority-changed', 'changed', 'comment', 'flag', 'stale', 'incomplete', 'needs-refinement']);
const keep: PoOption = { id: 'keepChange', label: 'Approve', action: 'keepChange' };
const revert: PoOption = { id: 'revertChange', label: 'Disapprove', action: 'revertChange', writes: true };

/** A decision's own choices, ahead of the fixed buttons. */
function choicesOf(item: TrackerItem): PoOption[] {
  const d = item.decision;
  if (!d?.options) return [];
  return d.options.map((o) => ({ id: `choice:${o.id}` as PoOptionId, label: o.label, choice: o, ...(d.multi ? { multi: true } : {}) }));
}

const STAGE_WORD = { refining: 'Refine by Devs', readyForCheck: 'Refined', backlogReady: 'Ready' } as const;

/** A story that moved backwards: Reply, Tag Refine by Devs, Move to the right stage, Unblock (open the blocker), then chat and Jira. Each is the registry's own action. */
function movedBackOptions(item: TrackerItem): PoOption[] {
  const m = item.movedBack;
  const stage = m?.fromStage ?? 'refining';
  const out: PoOption[] = [reply, { id: 'tagRefineByDevs', label: 'Tag Refine by Devs', action: 'tagRefineByDevs', writes: true }, { id: 'moveTo', label: `Move to ${STAGE_WORD[stage]}`, action: 'moveTicket', params: { stage }, writes: true }];
  if (m?.blockerKey) out.push({ id: 'openBlocker', label: 'Unblock', action: 'openInJira', params: { key: m.blockerKey } });
  out.push(chat, jira);
  return out;
}

/** A creation that is not in Jira yet: a batch (all, selected, one) or a single draft. */
function creationOptions(item: TrackerItem, opts: { creationCount?: number }): PoOption[] {
  if (item.key.startsWith('Batch')) {
    const n = opts.creationCount ?? item.children?.length ?? Number(/\((\d+)\)\s*$/.exec(item.title)?.[1] ?? NaN);
    return [
      { id: 'createAll', label: Number.isFinite(n) && n > 0 ? `Create all ${n}` : 'Create all', action: 'createBatch', writes: true },
      { id: 'createSelected', label: 'Create selected', action: 'createBatch', writes: true, needsSelection: true },
      { id: 'createDraft', label: 'Create this one', action: 'createDraft', writes: true },
      chat,
    ];
  }
  return [{ id: 'createDraft', label: 'Create', action: 'createDraft', writes: true }, chat];
}

/** The buttons for one tracker item, in the order they are drawn. */
export function optionsFor(item: TrackerItem, opts: { creationCount?: number } = {}): PoOption[] {
  const base = ((): PoOption[] => {
    switch (item.kind) {
      case 'creating-ticket':
      case 'creating-batch':
      case 'draft-ready':
        return creationOptions(item, opts);
      case 'refused-create':
        return item.key.startsWith('Batch')
          ? [{ id: 'createAll', label: 'Try the rest again', action: 'createBatch', writes: true }, { id: 'createSelected', label: 'Try selected', action: 'createBatch', writes: true, needsSelection: true }, chat]
          : [{ id: 'createDraft', label: 'Try again', action: 'createDraft', writes: true }, chat];
      case 'comment':
      case 'developer-question':
        return [reply, up, down, chat, jira];
      case 'changed':
        return item.decision ? [...choicesOf(item), chat, jira] : [keep, revert, chat, jira];
      case 'gap':
      case 'decision':
        return [...choicesOf(item), chat];
      case 'moved-back':
        return movedBackOptions(item);
      // The developers refined it: the PO reads it and marks it Ready (the board's Ready column)
      case 'refined':
        return [{ id: 'markReady', label: 'Mark as Ready', action: 'markBacklogReady', writes: true }, reply, chat, jira];
      case 'incomplete':
        return [{ id: 'runResearch', label: 'Run research', action: 'researchRun' }, { id: 'tagRefineByDevs', label: 'Tag Refine by Devs', action: 'tagRefineByDevs', writes: true }, chat, jira];
      case 'pending':
      case 'blocked':
      case 'flag':
      case 'stale':
      case 'priority-changed':
      case 'needs-refinement':
        return [reply, chat, jira];
      case 'researching':
        return [{ id: 'answerNow', label: 'Answer now', action: 'researchAnswerNow' }, { id: 'stop', label: 'Stop', action: 'researchStop' }, chat, jira];
      case 'drafting':
        return [{ id: 'answerNow', label: 'Answer now', builtIn: 'S5' }, { id: 'stop', label: 'Stop', builtIn: 'S5' }, chat];
      case 'adhoc':
        return [chat];
      // An agent's question: its options are answered on the Dev-style question card (the cockpit's gate registry), or in its chat
      case 'needs-input':
        return [chat, ...(DRAFT_NUMBER_RE.test(item.key) || !/-\d+$/.test(item.key) ? [] : [jira])];
      case 'queued':
        return [chat, jira];
      case 'watching':
        return [chat, jira];
      default: {
        const unmapped: never = item.kind;
        throw new Error(`no options for the tracker kind: ${String(unmapped)}`);
      }
    }
  })();
  const out = base.filter((o) => o.id !== 'openInJira' || hasJiraKey(item));
  return item.group === 'needs-you' && LEAVABLE.has(item.kind) && !item.decision && hasJiraKey(item) ? [...out, leave] : out;
}
