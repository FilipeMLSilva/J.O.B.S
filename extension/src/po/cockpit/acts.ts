// What a click in the PO focus panel does. A button is a `PoOption` (po/tracker/options.ts `optionsFor`); this maps it onto ONE registry call (the same
// entries the command and the chat tool run), so the panel cannot drift from them. The consent rules live here and in the registry, nothing else:
//   - a write reaches Jira only with the person's yes for exactly the text the registry would ask: a reply the person typed and sent is its own yes
//     (the click on Send, text in the box); every other write asks first (`confirm`, a modal in production) and a "no" writes nothing;
//   - what is local (a thumb, Approve, a gap's answer) needs no question; navigation needs nothing;
//   - the registry itself refuses outside PO mode, with the kill switch on, and with no or a mismatched consent (registry.test.ts), so a door that
//     forgot to ask still cannot write.
// Free of `vscode`: the registry and the confirmation are ports.

import type { PoCall, PoParams, PoResult } from '../actions/types.js';
import { consentFor } from '../actions/registry.js';
import type { PoOption } from '../tracker/options.js';
import type { TrackerItem } from '../tracker/types.js';

export interface PoActsPorts {
  registry: { get(id: string): { kind: string } | undefined; invoke(id: string, raw: unknown, call: PoCall): Promise<PoResult>; confirmationFor(id: string, raw: unknown): { ok: true; text: string; params: PoParams } | { ok: false; message: string } };
  /** Asks the person, in plain words, before a write (a modal in the editor). */
  confirm(text: string): Promise<boolean>;
}

export interface OptionInput {
  /** The reply box's text (Send). */
  text?: string;
  /** "Also record as a decision". */
  record?: boolean;
  /** The change the item is about (from the detail), when its decision does not carry it. */
  changeId?: string;
}

export interface OptionOutcome {
  ok: boolean;
  /** The plain sentence the panel shows. */
  message: string;
  /** The item is settled: the panel returns to the Overview. */
  resolved: boolean;
  /** Which registry action ran (absent when none did). */
  action?: string;
  /** The person said no, or there was nothing to send: nothing was done. */
  declined?: boolean;
}

/** The change id out of a `po-change:KEY:CHANGEID` decision. */
export const changeIdOf = (item: Pick<TrackerItem, 'decision'>): string | undefined => {
  const id = item.decision?.id;
  return id?.startsWith('po-change:') ? id.split(':').slice(2).join(':') : undefined;
};

/** The gap id out of a `po-gap:DRAFT:GAP` decision (a draft number has a space and a `#`, never a colon). */
export const gapIdOf = (item: Pick<TrackerItem, 'decision'>): string | undefined => {
  const id = item.decision?.id;
  return id && /^po-(grouped-)?gap:/.test(id) ? id.split(':').slice(2).join(':') : undefined;
};

type Plan = { id: string; params: PoParams; /** a write that needs the person's question first */ ask: boolean; resolves: boolean } | { error: string };

/** One option onto one registry call. */
export function planOption(item: TrackerItem, o: PoOption, input: OptionInput = {}): Plan {
  const key = item.key;
  switch (o.id) {
    case 'openInChat':
      return { id: 'openInChat', params: { key }, ask: false, resolves: false };
    case 'openInJira':
      return { id: 'openInJira', params: { key }, ask: false, resolves: false };
    case 'quickReply': {
      const text = (input.text ?? '').trim();
      if (!text) return { error: 'Write the reply first. Nothing was sent.' };
      return { id: 'quickReply', params: { key, text, ...(input.record ? { recordAsDecision: true } : {}) }, ask: false, resolves: true };
    }
    case 'answerNow':
      if (o.action) return { id: o.action, params: { key }, ask: false, resolves: false };
      break;
    case 'stop':
      if (o.action) return { id: o.action, params: { key }, ask: false, resolves: false };
      break;
    case 'runResearch':
      return { id: 'researchRun', params: { key }, ask: false, resolves: false };
    case 'tagRefineByDevs':
      return { id: 'tagRefineByDevs', params: { key }, ask: true, resolves: true };
    case 'moveTo':
      return { id: 'moveTicket', params: { key, ...(o.params ?? {}) }, ask: true, resolves: true };
    case 'openBlocker':
      return { id: 'openInJira', params: { key: String(o.params?.key ?? key) }, ask: false, resolves: false };
    case 'leaveIt':
      return { id: 'leaveIt', params: { key, reasons: [item.kind, ...(item.also ?? [])].join(',') }, ask: false, resolves: true };
    case 'acknowledge-up':
    case 'acknowledge-down':
      return { id: 'acknowledge', params: { key, reaction: o.id === 'acknowledge-up' ? 'up' : 'down' }, ask: false, resolves: true };
    case 'keepChange':
    case 'revertChange': {
      const changeId = changeIdOf(item) ?? input.changeId;
      if (!changeId) return { error: 'Which change is this? It could not be found, so nothing was done.' };
      return { id: o.id, params: { key, changeId }, ask: o.id === 'revertChange', resolves: true };
    }
    default:
      break;
  }
  if (o.choice) {
    const changeId = changeIdOf(item) ?? input.changeId;
    if (item.decision?.kind === 'po-change') {
      if (!changeId) return { error: 'Which change is this? It could not be found, so nothing was done.' };
      return o.choice.id === 'keep' ? { id: 'keepChange', params: { key, changeId }, ask: false, resolves: true } : { id: 'revertChange', params: { key, changeId }, ask: true, resolves: true };
    }
    const gap = gapIdOf(item);
    if (gap && o.choice.id !== undefined) return { id: 'answerGap', params: { draftId: key, gapId: gap, answer: o.choice.id }, ask: false, resolves: true };
    return { id: 'recordDecision', params: { key, text: o.choice.label }, ask: true, resolves: true };
  }
  return { error: `${o.label} is not available yet, so nothing was done.` };
}

/** Runs one option. Never throws: a refusal or a "no" comes back as plain words. */
export async function runOption(ports: PoActsPorts, item: TrackerItem, o: PoOption, input: OptionInput = {}): Promise<OptionOutcome> {
  const plan = planOption(item, o, input);
  if ('error' in plan) return { ok: false, message: plan.error, resolved: false, declined: true };
  return runPlan(ports, plan);
}

/** One registry call with the consent rules above (the research buttons, which are not tracker options, use this too). */
export async function runPlan(ports: PoActsPorts, plan: { id: string; params: PoParams; ask: boolean; resolves: boolean }): Promise<OptionOutcome> {
  const asked = ports.registry.confirmationFor(plan.id, plan.params);
  if (!asked.ok) return { ok: false, message: asked.message, resolved: false, action: plan.id };
  // A write is consented to for exactly the text the registry asks; a local action or navigation has no consent.
  const writes = ports.registry.get(plan.id)?.kind === 'write';
  let call: PoCall = { origin: 'panel' };
  if (writes) {
    if (plan.ask && !(await ports.confirm(asked.text))) return { ok: false, message: 'Nothing was written.', resolved: false, action: plan.id, declined: true };
    call = { origin: 'panel', consent: consentFor('panel-click', asked.text) };
  }
  const r = await ports.registry.invoke(plan.id, plan.params, call);
  return r.ok ? { ok: true, message: r.message, resolved: plan.resolves, action: plan.id } : { ok: false, message: r.message, resolved: false, action: plan.id };
}
