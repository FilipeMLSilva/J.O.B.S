// A question for the person, asked IN the cockpit page as a decision card in
// Dev's style, not a VS Code popup. Pure: what can be asked, the pending questions, their HTML; `pageAskVscode.ts` routes an ask here or (when the page
// cannot be the place) to a native fallback.
//
// Kinds:
//   confirm  one yes (the exact words of what will be done in `detail`) and Cancel. A consent stays a consent: the person reads what happens, then clicks.
//   choose   one of a few answers (buttons); more than three become a list.
//   pick     one or several of a list (`multi`): searchable, the likely ones ticked, Select / Cancel. The "which repositories" question is one.
//   input    a line of text (an inline field, checked against `pattern` and `validate`), Save / Cancel.
//   note     something the person must read before going on (what a modal alert was): its words and one OK.

import { esc } from './focus.js';
import { renderMarkdown } from './markdown.js';

// `subject` names what is asked ("new-board", "repos:SHOP-47"); the same subject asked again
// while its card is open is NOT a second card: the open one is brought back into view and both callers get its one answer. A button that raises a question
// carries the same `data-ask-subject`, and the page keeps it off while that card is open. Different questions are independent runs: they stack, each its
// own card, with Dev's gap between them.
type AskBase = { title: string; detail?: string; key?: string; subject?: string };
export type AskSpec =
  | (AskBase & { kind: 'confirm'; yes: string })
  | (AskBase & { kind: 'choose'; options: readonly string[] })
  | (AskBase & { kind: 'pick'; options: readonly { id: string; label: string; note?: string }[]; multi: boolean; likely?: readonly string[]; done?: string; search?: string })
  | (AskBase & { kind: 'input'; placeholder?: string; value?: string; pattern?: string; invalid?: string; done?: string; validate?: (text: string) => string | undefined | null })
  | (AskBase & { kind: 'note'; ok?: string; tone?: 'info' | 'error' });

/** What makes two questions the same: the subject the caller names, else the kind, the item, the question and its exact words (detail, yes, options). */
export const askSubject = (s: AskSpec): string => {
  if (s.subject !== undefined) return s.subject;
  // The exact words count: a question with other detail, yes-label or options is another question, never the open card's answer
  const words = s.kind === 'confirm' ? s.yes : s.kind === 'choose' ? s.options.join('') : s.kind === 'pick' ? `${s.multi}:${s.options.map((o) => o.id).join('')}` : s.kind === 'note' ? `${s.ok ?? ''}` : `${s.pattern ?? ''}`;
  return [s.kind, s.key ?? '', s.title, s.detail ?? '', words].join('|');
};

/** The person's answer: `value` (the yes's label, the chosen answer, the text) and `values` (what was ticked); `ok: false` = Cancel, or nobody answered. */
export type AskAnswer = { ok: true; value: string; values: string[] } | { ok: false };

interface Pending {
  id: string;
  spec: AskSpec;
  resolve: (a: AskAnswer) => void;
  answer: Promise<AskAnswer>;
  /** Asked again while open: the page brings the card back into view each time this grows. */
  nudge: number;
  /** A toast said it while the page was hidden. */
  told?: boolean;
  /** An input that did not pass its pattern: said under the field, the question stays. */
  error?: string;
}

/** More than this many answers are a list, never a row of buttons. */
export const MAX_BUTTONS = 3;

export class PageAsks {
  private readonly pending: Pending[] = [];
  private seq = 0;

  constructor(private readonly changed: () => void) {}

  get count(): number {
    return this.pending.length;
  }

  /** Asks in the page; resolves with the person's answer (the page is redrawn with the card, and again without it once answered). */
  ask(spec: AskSpec): Promise<AskAnswer> {
    const same = this.pending.find((p) => askSubject(p.spec) === askSubject(spec));
    if (same) {
      same.nudge += 1;
      this.changed();
      return same.answer;
    }
    const id = `ask${++this.seq}`;
    let resolve: (a: AskAnswer) => void = () => undefined;
    const answer = new Promise<AskAnswer>((r) => (resolve = r));
    this.pending.push({ id, spec, resolve, answer, nudge: 0 });
    this.changed();
    return answer;
  }

  /**
   * The page's answer to one question: `yes`, `opt` (a choose answer, `value`), `done` (a pick: `ids`, an input: `value`) or `cancel`. False when the
   * question is not pending (answered already, or never asked) or the answer does not fit it (an unknown option, nothing ticked, text that fails its pattern).
   */
  answer(id: string, op: string, value?: string, ids?: readonly string[]): boolean {
    const p = this.pending.find((x) => x.id === id);
    if (!p) return false;
    const s = p.spec;
    let a: AskAnswer | undefined;
    if (op === 'cancel') a = { ok: false };
    else if (op === 'yes' && s.kind === 'confirm') a = { ok: true, value: s.yes, values: [s.yes] };
    else if (op === 'yes' && s.kind === 'note') a = { ok: true, value: s.ok ?? 'OK', values: [s.ok ?? 'OK'] };
    else if (op === 'opt' && s.kind === 'choose' && value !== undefined && s.options.includes(value)) a = { ok: true, value, values: [value] };
    else if (op === 'done' && s.kind === 'pick') {
      const known = new Set(s.options.map((o) => o.id));
      const got = [...new Set((ids ?? []).filter((x) => known.has(x)))];
      if (got.length === 0 || (!s.multi && got.length > 1)) return false;
      a = { ok: true, value: got[0]!, values: got };
    } else if (op === 'done' && s.kind === 'input') {
      const text = (value ?? '').trim();
      const why = s.pattern && !new RegExp(s.pattern).test(text) ? s.invalid ?? 'That does not fit. Try again.' : s.validate?.(text) || undefined;
      if (why) {
        p.error = why;
        this.changed();
        return false;
      }
      a = { ok: true, value: text, values: [text] };
    }
    if (!a) return false;
    this.pending.splice(this.pending.indexOf(p), 1);
    p.resolve(a);
    this.changed();
    return true;
  }

  /** The questions nobody has been told about since the page was hidden; each is given once. */
  untold(): AskSpec[] {
    const out = this.pending.filter((p) => !p.told);
    for (const p of out) p.told = true;
    return out.map((p) => p.spec);
  }

  /** Takes every pending question away (the page is closing): each goes to `elsewhere` (a native fallback), whose answer is the question's. */
  handOver(elsewhere: (spec: AskSpec) => Promise<AskAnswer>): void {
    for (const p of this.pending.splice(0)) void elsewhere(p.spec).then(p.resolve, () => p.resolve({ ok: false }));
  }

  html(): string {
    return this.pending.map(renderAsk).join('');
  }
}

const btn = (id: string, op: string, label: string, cls = '', extra = ''): string => `<button type="button" class="act${cls ? ` ${cls}` : ''}" data-act="ask" data-id="${esc(id)}" data-data="${esc(op)}"${extra}>${esc(label)}</button>`;

/** One question as Dev's decision card: who asks and about what, the question, its words, then its answers (the first the primary). */
export function renderAsk(p: { id: string; spec: AskSpec; error?: string; nudge?: number }): string {
  const s = p.spec;
  const head = `<p class="dl"><i class="dot tone-${s.kind === 'note' && s.tone === 'error' ? 'red' : 'blue'}" aria-hidden="true"></i><span class="lbl tl">${esc(s.key ? `J.O.B.S asks · ${s.key}` : 'J.O.B.S asks')}</span></p><p class="dq">${esc(s.title)}</p>${s.detail ? `<div class="note md ask-detail">${renderMarkdown(s.detail)}</div>` : ''}`;
  let body = '';
  let acts = '';
  if (s.kind === 'confirm') acts = `${btn(p.id, 'yes', s.yes, 'primary')}${btn(p.id, 'cancel', 'Cancel', 'ghost')}`;
  else if (s.kind === 'note') acts = btn(p.id, 'yes', s.ok ?? 'OK', 'primary');
  else if (s.kind === 'choose' && s.options.length <= MAX_BUTTONS) acts = `${s.options.map((o, n) => btn(p.id, 'opt', o, n === 0 ? 'primary' : '', ` data-value="${esc(o)}"`)).join('')}${btn(p.id, 'cancel', 'Cancel', 'ghost')}`;
  else if (s.kind === 'choose' || s.kind === 'pick') {
    const multi = s.kind === 'pick' && s.multi;
    const opts = s.kind === 'pick' ? s.options : s.options.map((o) => ({ id: o, label: o }));
    const likely = new Set(s.kind === 'pick' ? s.likely ?? [] : []);
    const rows = opts
      .map((o) => {
        const on = likely.has(o.id);
        const note = 'note' in o && o.note ? `<span class="m">${esc(o.note)}</span>` : '';
        return `<button type="button" class="mi${on ? ' on' : ''}" role="option" aria-selected="${on}" data-act="ask" data-id="${esc(p.id)}" data-data="${multi ? 'tick' : s.kind === 'choose' ? 'opt' : 'one'}" data-value="${esc(o.id)}" data-filter="${esc(`${o.id} ${o.label}`.toLowerCase())}">${multi ? '<span class="cbx" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3.2L13 5"></path></svg></span>' : ''}<span>${esc(o.label)}</span>${note}</button>`;
      })
      .join('');
    const search = s.kind === 'pick' && s.search ? s.search : 'Search';
    body = `<div class="menu askmenu" role="listbox"${multi ? ' aria-multiselectable="true"' : ''} aria-label="${esc(s.title)}"><div class="askfind"><input class="pg-inp" data-po-search placeholder="${esc(search)}" aria-label="${esc(search)}" autocomplete="off"></div><div class="mopts">${rows}</div></div>`;
    // one answer of a list is taken at its click (like the in-page picker); several are ticked, then Select
    acts = multi ? `${btn(p.id, 'done', s.kind === 'pick' ? s.done ?? 'Select' : 'Select', 'primary')}${btn(p.id, 'cancel', 'Cancel', 'ghost')}` : btn(p.id, 'cancel', 'Cancel', 'ghost');
  } else if (s.kind === 'input') {
    body = `<input class="pg-inp askin" data-ask-input="${esc(p.id)}" aria-label="${esc(s.title)}"${s.placeholder ? ` placeholder="${esc(s.placeholder)}"` : ''} value="${esc(s.value ?? '')}" autocomplete="off" spellcheck="false">${p.error ? `<p class="caution tone-yellow" role="status">${esc(p.error)}</p>` : ''}`;
    acts = `${btn(p.id, 'done', s.done ?? 'Save', 'primary')}${btn(p.id, 'cancel', 'Cancel', 'ghost')}`;
  }
  const tone = s.kind === 'note' && s.tone === 'error' ? 'red' : 'blue';
  return `<section class="decision tone-${tone} askcard" data-ask="${esc(p.id)}" data-ask-n="${p.nudge ?? 0}"${s.subject ? ` data-ask-subject="${esc(s.subject)}"` : ''} role="dialog" aria-label="${esc(s.title)}">${head}${body}<p class="row-actions">${acts}</p></section>`;
}
