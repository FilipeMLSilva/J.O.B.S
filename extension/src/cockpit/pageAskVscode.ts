// Where J.O.B.S asks the person. THE RULE:
//   - A question about an item or a run is asked IN the cockpit page (`pageAsk.ts`: Dev's decision card; a list to search and tick for many answers; an
//     inline field for text) whenever the cockpit is open and showing. A consent asked there means exactly what the popup meant: the person reads what
//     will be done and clicks; the click is the page's own (`panel-click`).
//   - Native only when the page cannot be the place: the cockpit is closed or hidden (a command from the Command Palette, a run going on in the
//     background). Then it is scalable: a modal has at most one answer button besides Cancel, a choice of more than three is a QuickPick (searchable,
//     several ticked when several may be chosen), text is an input box.
//   - Always native, never routed here: a Copilot chat tool's own confirmation card (VS Code's), token and password boxes (SecretStorage), opening a URL.
// A question the page was holding when the page closed is asked again natively (`PageAsks.handOver`).

import * as vscode from 'vscode';
import { MAX_BUTTONS, PageAsks, type AskAnswer, type AskSpec } from './pageAsk.js';
import { clipForPopup } from '../autonomy/approvals.js';

/** A native modal shows plain text: the markdown marks go, and a long text shows its start (the page and the chat have it whole). */
export function nativeDetail(md: string): string {
  const plainText = md
    .replace(/```[a-z]*\n?/g, '')
    .replace(/^#{1,6}\s+(.*)$/gm, (_m, h: string) => h.toUpperCase())
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
  return clipForPopup(plainText);
}

let hub: { asks: PageAsks; shown: () => boolean } | undefined;

/** The cockpit page (set when it is created, cleared when it closes). */
export function setPageAsks(h: { asks: PageAsks; shown: () => boolean } | undefined): void {
  if (hub && !h) hub.asks.handOver(askNative);
  hub = h;
}

/** The page was hidden with a question on it: one message says so, and brings it back. The question stays in the page. */
export function tellWaiting(asks: PageAsks, show: () => void): void {
  const left = asks.untold();
  if (!left.length) return;
  const first = `${left[0]!.key ? `${left[0]!.key}: ` : ''}${left[0]!.title}`;
  void Promise.resolve(vscode.window.showInformationMessage(`J.O.B.S waits for your answer: ${first}${left.length > 1 ? ` (and ${left.length - 1} more)` : ''}`, 'Show')).then((r) => (r === 'Show' ? show() : undefined));
}

/** The page's questions, when there is a page. */
export const pageAsks = (): PageAsks | undefined => hub?.asks;

/** Asks the person: in the page when it is showing, else natively (see the rule above). */
export function askPerson(spec: AskSpec): Promise<AskAnswer> {
  return hub && hub.shown() ? hub.asks.ask(spec) : askNative(spec);
}

/** The native fallback: one answer button at most besides Cancel in a modal, a QuickPick for more, an input box for text. */
export async function askNative(raw: AskSpec): Promise<AskAnswer> {
  const no: AskAnswer = { ok: false };
  const spec: AskSpec = raw.detail ? { ...raw, detail: nativeDetail(raw.detail) } : raw;
  const title = spec.key ? `J.O.B.S · ${spec.key}: ${spec.title}` : `J.O.B.S: ${spec.title}`;
  if (spec.kind === 'note') {
    const opts = { modal: true, ...(spec.detail ? { detail: spec.detail } : {}) };
    await (spec.tone === 'error' ? vscode.window.showErrorMessage(title, opts) : vscode.window.showInformationMessage(title, opts));
    return { ok: true, value: spec.ok ?? 'OK', values: [spec.ok ?? 'OK'] };
  }
  if (spec.kind === 'confirm') {
    const r = await vscode.window.showWarningMessage(title, { modal: true, ...(spec.detail ? { detail: spec.detail } : {}) }, spec.yes);
    return r === spec.yes ? { ok: true, value: r, values: [r] } : no;
  }
  if (spec.kind === 'choose' && spec.options.length <= MAX_BUTTONS - 1) {
    const r = await vscode.window.showWarningMessage(title, { modal: true, ...(spec.detail ? { detail: spec.detail } : {}) }, ...spec.options);
    return r ? { ok: true, value: r, values: [r] } : no;
  }
  if (spec.kind === 'choose' || spec.kind === 'pick') {
    const items = spec.kind === 'pick' ? spec.options.map((o) => ({ label: o.label, id: o.id, ...(o.note ? { description: o.note } : {}), picked: spec.likely?.includes(o.id) ?? false })) : spec.options.map((o) => ({ label: o, id: o, picked: false }));
    const many = spec.kind === 'pick' && spec.multi;
    const opts = { title, ...(spec.detail ? { placeHolder: spec.detail } : {}), matchOnDescription: true, ignoreFocusOut: true };
    if (many) {
      const picked = await vscode.window.showQuickPick(items, { ...opts, canPickMany: true });
      return picked && picked.length ? { ok: true, value: picked[0]!.id, values: picked.map((p) => p.id) } : no;
    }
    const picked = await vscode.window.showQuickPick(items, opts);
    return picked ? { ok: true, value: picked.id, values: [picked.id] } : no;
  }
  const pattern = spec.pattern ? new RegExp(spec.pattern) : undefined;
  const check = (v: string): string | undefined => (pattern && !pattern.test(v.trim()) ? spec.invalid ?? 'That does not fit.' : spec.validate?.(v.trim()) || undefined);
  const text = await vscode.window.showInputBox({ title, ...(spec.detail ? { prompt: spec.detail } : {}), ...(spec.placeholder ? { placeHolder: spec.placeholder } : {}), ...(spec.value ? { value: spec.value } : {}), ignoreFocusOut: true, ...(pattern || spec.validate ? { validateInput: check } : {}) });
  return text !== undefined ? { ok: true, value: text.trim(), values: [text.trim()] } : no;
}

/** A yes/no consent: true only on the person's click on `yes` (in the page or the modal). */
export const askYes = async (title: string, detail: string | undefined, yes: string, key?: string): Promise<boolean> => (await askPerson({ kind: 'confirm', title, yes, ...(detail ? { detail } : {}), ...(key ? { key } : {}) })).ok;

// ---- the shapes VS Code's own popups had, asked the J.O.B.S way (askPerson) -------------

type AskAbout = { detail?: string; key?: string; subject?: string };
const about = (o: AskAbout): AskAbout => ({ ...(o.detail ? { detail: o.detail } : {}), ...(o.key ? { key: o.key } : {}), ...(o.subject ? { subject: o.subject } : {}) });
/** The question's own words: a "J.O.B.S: " the caller put in front is the card's (and the modal's) already. */
const plain = (title: string): string => title.replace(/^J\.O\.B\.S:\s*/, '');

/** The cockpit page is open and showing: a question goes there. */
export const pageShowing = (): boolean => !!hub && hub.shown();

/**
 * What `showXMessage(text, { modal }, ...buttons)` asked: the label of the button clicked, undefined on Cancel. One button is a consent, more a choice.
 * `toast`: it was a notification with buttons, not a modal; with the page not showing it stays one (`warn` for a warning), so nothing blocks the window.
 */
export async function askButtons(title: string, buttons: readonly string[], o: AskAbout & { toast?: boolean; warn?: boolean } = {}): Promise<string | undefined> {
  const list = [...new Set(buttons.filter(Boolean))];
  if (o.toast && !pageShowing()) {
    const text = o.detail ? `${title} ${o.detail}` : title;
    return o.warn ? vscode.window.showWarningMessage(text, ...list) : vscode.window.showInformationMessage(text, ...list);
  }
  if (list.length === 0) {
    await askNote(title, o);
    return undefined;
  }
  const a = await askPerson(list.length === 1 ? { kind: 'confirm', title: plain(title), yes: list[0]!, ...about(o) } : { kind: 'choose', title: plain(title), options: list, ...about(o) });
  return a.ok ? a.value : undefined;
}

/** What a modal alert with only OK was: the person reads it, then goes on. */
export async function askNote(title: string, o: AskAbout & { tone?: 'info' | 'error' } = {}): Promise<void> {
  await askPerson({ kind: 'note', title: plain(title), ...(o.tone ? { tone: o.tone } : {}), ...about(o) });
}

/** One entry of a list: what the person sees, and the value it stands for. */
export interface AskItem<T> {
  label: string;
  description?: string;
  detail?: string;
  picked?: boolean;
  value: T;
}

const pickSpec = <T>(title: string, items: readonly AskItem<T>[], multi: boolean, o: AskAbout & { placeholder?: string; done?: string }): AskSpec => ({
  kind: 'pick',
  title: plain(title || o.placeholder || 'Choose'),
  ...about({ ...o, ...(title && o.placeholder && !o.detail ? { detail: o.placeholder } : {}) }),
  multi,
  options: items.map((it, n) => ({ id: String(n), label: it.label, ...([it.description, it.detail].filter(Boolean).length ? { note: [it.description, it.detail].filter(Boolean).join(' · ') } : {}) })),
  likely: items.flatMap((it, n) => (it.picked ? [String(n)] : [])),
  ...(o.done ? { done: o.done } : {}),
});

/** What `showQuickPick` asked: the value of the entry chosen, undefined on Cancel. */
export async function askPick<T>(title: string, items: readonly AskItem<T>[], o: AskAbout & { placeholder?: string } = {}): Promise<T | undefined> {
  if (items.length === 0) return undefined;
  const a = await askPerson(pickSpec(title, items, false, o));
  return a.ok ? items[Number(a.value)]?.value : undefined;
}

/** What `showQuickPick({ canPickMany })` asked: the values ticked, undefined on Cancel. */
export async function askPickMany<T>(title: string, items: readonly AskItem<T>[], o: AskAbout & { placeholder?: string; done?: string } = {}): Promise<T[] | undefined> {
  if (items.length === 0) return undefined;
  const a = await askPerson(pickSpec(title, items, true, o));
  return a.ok ? a.values.map((v) => items[Number(v)]?.value).filter((v): v is T => v !== undefined) : undefined;
}

/** Plain strings as a list: the one chosen. */
export const askPickText = (title: string, items: readonly string[], o: AskAbout & { placeholder?: string } = {}): Promise<string | undefined> => askPick(title, items.map((s) => ({ label: s, value: s })), o);

/** What `showInputBox` asked: the text (trimmed), undefined on Cancel. `validate` says what is wrong with it, or nothing. Never for a secret: those keep VS Code's password box. */
export async function askText(title: string, o: AskAbout & { prompt?: string; value?: string; placeholder?: string; validate?: (text: string) => string | undefined | null; done?: string } = {}): Promise<string | undefined> {
  const a = await askPerson({
    kind: 'input',
    title: plain(title || o.prompt || 'Your answer'),
    ...about({ ...o, ...(title && o.prompt && !o.detail ? { detail: o.prompt } : {}) }),
    ...(o.placeholder ? { placeholder: o.placeholder } : {}),
    ...(o.value ? { value: o.value } : {}),
    ...(o.validate ? { validate: o.validate } : {}),
    ...(o.done ? { done: o.done } : {}),
  });
  return a.ok ? a.value : undefined;
}
