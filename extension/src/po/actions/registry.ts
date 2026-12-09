// The PO action registry. ONE `invoke` for every door (command, chat tool, panel act); the guards live here, not in the doors:
//   1. the parameters are checked against the action's own list: an unknown parameter (an `intent`, say) is refused, never ignored;
//   2. a write needs PO mode, the kill switch off, and the person's consent for exactly the text shown (`PoConsent.text`);
//   3. a local-state action needs PO mode; navigation needs nothing;
//   4. the handler runs; a refusal or failure comes back as plain words, never a throw;
//   5. a panel-originated action is recorded in the item's own history (the chat reads it through the focus tool when asked, nothing is pushed into Copilot);
//      a chat-originated one tells the panel it filled something.
// Free of `vscode`, so every rule is tested with fakes (registry.test.ts).

import { PO_ACTIONS } from './actions.js';
import { PoRefuse } from './refuse.js';
import { normaliseDraftNumber } from '../tracker/creations.js';
import type { ParamSpec, PoActionDef, PoActionId, PoActionPorts, PoCall, PoConsent, PoParams, PoRefusal, PoResult } from './types.js';
import { AUTONOMY_ACTIONS, PO_ACTION_IDS } from './types.js';

export { PoRefuse };

const TICKET_KEY = /^[A-Z][A-Z0-9_]*-\d{1,9}$/;
const DEFAULT_MAX = 2000;

export function isPoActionId(id: string): id is PoActionId {
  return (PO_ACTION_IDS as readonly string[]).includes(id);
}

/** Checks `raw` against `def.params`. Returns the clean parameters or the reason, in plain words. Unknown names are refused. */
export function checkParams(def: Pick<PoActionDef, 'params'>, raw: unknown): { ok: true; params: PoParams } | { ok: false; message: string } {
  const given = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  for (const name of Object.keys(given)) {
    if (!(name in def.params)) return { ok: false, message: `"${name}" is not something this action takes, so nothing was done.` };
  }
  const out: PoParams = {};
  for (const [name, spec] of Object.entries(def.params)) {
    const v = given[name];
    if (v === undefined || v === null) {
      if (spec.required) return { ok: false, message: `"${name}" is missing: ${spec.description}` };
      continue;
    }
    const clean = cleanValue(name, spec, v);
    if (typeof clean === 'object' && clean !== null && 'error' in clean && !Array.isArray(clean)) return { ok: false, message: (clean as { error: string }).error };
    out[name] = clean;
  }
  return { ok: true, params: out };
}

function cleanValue(name: string, spec: ParamSpec, v: unknown): unknown {
  if (spec.type === 'boolean') return typeof v === 'boolean' ? v : { error: `"${name}" must be true or false.` };
  if (spec.type === 'string[]') {
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return { error: `"${name}" must be a list of words.` };
    const list = v.map((x: string) => x.trim()).filter(Boolean);
    if (list.some((x) => x.length > 255 || /[\u0000-\u001f]/.test(x))) return { error: `"${name}" has an entry that is too long or has control characters.` };
    return [...new Set(list)];
  }
  if (typeof v !== 'string') return { error: `"${name}" must be text.` };
  const draft = name === 'key' && spec.draftOk ? normaliseDraftNumber(v) : undefined;
  const text = draft ?? (name === 'key' ? v.trim().toUpperCase() : v.trim());
  if (spec.required && !text) return { error: `"${name}" is empty: ${spec.description}` };
  if (name === 'key' && !draft && !TICKET_KEY.test(text)) return { error: `"${v}" is not a ticket key like SHOP-41.` };
  if (text.length > (spec.maxLength ?? DEFAULT_MAX)) return { error: `"${name}" is longer than ${spec.maxLength ?? DEFAULT_MAX} characters.` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return { error: `"${name}" has control characters.` };
  if (spec.oneOf && !spec.oneOf.includes(text)) return { error: `"${name}" must be one of: ${spec.oneOf.join(', ')}.` };
  return text;
}

/** The consent a door builds once the person said yes to `text`. */
export function consentFor(via: PoConsent['via'], text: string): PoConsent {
  return { via, text };
}

export class PoActionRegistry {
  private readonly byId: ReadonlyMap<PoActionId, PoActionDef>;

  constructor(
    private readonly ports: PoActionPorts,
    defs: readonly PoActionDef[] = PO_ACTIONS,
  ) {
    this.byId = new Map(defs.map((d) => [d.id, d]));
  }

  list(): readonly PoActionDef[] {
    return [...this.byId.values()];
  }

  get(id: string): PoActionDef | undefined {
    return isPoActionId(id) ? this.byId.get(id) : undefined;
  }

  /** The plain-language question for these parameters, or an error sentence when they are not valid. */
  confirmationFor(id: string, raw: unknown): { ok: true; text: string; params: PoParams } | { ok: false; message: string } {
    const def = this.get(id);
    if (!def) return { ok: false, message: `There is no PO action called "${id}".` };
    const checked = checkParams(def, raw);
    return checked.ok ? { ok: true, text: this.textOf(def, checked.params), params: checked.params } : checked;
  }

  /** The question for these parameters: the action's own, or the one that reads what the ports hold (`describe`). */
  textOf(def: PoActionDef, params: PoParams): string {
    return def.describe ? def.describe(params, this.ports) : def.confirm(params);
  }

  async invoke(id: string, raw: unknown, call: PoCall): Promise<PoResult> {
    const def = this.get(id);
    if (!def) return { ok: false, id, refusal: 'unknown-action', message: `There is no PO action called "${id}".` };
    // An autonomy switch is the person's standing consent for its OWN act only: of every action, just `createDraft` may be called with this origin. The rest never run on their own.
    if (call.origin === 'autonomy' && !AUTONOMY_ACTIONS.has(def.id)) return { ok: false, id, refusal: 'no-consent', message: `"${def.title}" is never done by an autonomy switch: it is always yours, so nothing was done.` };
    const checked = checkParams(def, raw);
    if (!checked.ok) return { ok: false, id, refusal: 'invalid', message: checked.message };
    const { params } = checked;
    const refused = await this.gate(def, params, call);
    if (refused) {
      this.ports.trace?.(`[jobs-po] ${id} refused: ${refused.refusal}`);
      return { ok: false, id, ...refused };
    }
    try {
      const done = await def.handler(params, { ports: this.ports, call });
      const at = this.ports.now();
      if (call.origin === 'panel') {
        // Nothing is pushed into Copilot: the line joins the item's own history, and the chat reads it through a tool call (`focus`) when asked.
        if (done.key) this.ports.state.recordActivity(done.key, done.echo);
        this.ports.events.emit({ type: 'activity', text: done.echo, ...(done.key ? { key: done.key } : {}), at });
      }
      else if (def.kind !== 'nav' && call.origin !== 'autonomy') this.ports.events.emit({ type: 'filled-from-chat', text: done.message, ...(done.key ? { key: done.key } : {}), ...(done.filled ? { area: done.filled } : {}), at });
      this.ports.trace?.(`[jobs-po] ${id} ok (${call.origin})`);
      return { ok: true, id: def.id, message: done.message, ...(done.data ? { data: done.data } : {}) };
    } catch (err) {
      if (err instanceof PoRefuse) {
        this.ports.trace?.(`[jobs-po] ${id} refused: ${err.refusal}`);
        return { ok: false, id, refusal: err.refusal, message: err.message };
      }
      const message = err instanceof Error ? err.message : String(err);
      this.ports.trace?.(`[jobs-po] ${id} failed`);
      return { ok: false, id, refusal: 'failed', message: `That did not work: ${message}` };
    }
  }

  private async gate(def: PoActionDef, params: PoParams, call: PoCall): Promise<{ refusal: PoRefusal; message: string } | undefined> {
    if (def.kind === 'nav') return undefined;
    if (def.kind === 'write' && (await this.ports.gate.stopped())) {
      return { refusal: 'kill-switch', message: 'J.O.B.S is stopped (kill switch), so nothing was written. The person must resume it.' };
    }
    if ((await this.ports.gate.mode()) !== 'po') {
      return { refusal: 'dev-mode', message: `J.O.B.S is in Dev mode and "${def.title}" is a PO action, so nothing was done. The person can switch with "J.O.B.S: Switch Mode".` };
    }
    if (def.kind === 'write') {
      const c = call.consent;
      if (!c) return { refusal: 'no-consent', message: `"${def.title}" writes to Jira and the person has not said yes, so nothing was written.` };
      if (c.text !== this.textOf(def, params)) return { refusal: 'no-consent', message: `The yes was for something else than "${def.title}" with these details, so nothing was written.` };
      if (c.via === 'panel-click' && call.origin !== 'panel') return { refusal: 'no-consent', message: 'A panel click only counts for a panel action, so nothing was written.' };
      if (c.via === 'autonomy' && call.origin !== 'autonomy') return { refusal: 'no-consent', message: 'A standing autonomy consent only counts for the switch that gave it, so nothing was written.' };
      if (c.via === 'tool-confirmation' && call.origin !== 'tool') return { refusal: 'no-consent', message: 'A chat confirmation only counts for a chat action, so nothing was written.' };
    }
    return undefined;
  }
}

/** JSON Schema of an action's parameters, for `contributes.languageModelTools[].inputSchema` (package.json is tested equal to this). */
export function inputSchemaOf(def: Pick<PoActionDef, 'params'>): { type: 'object'; properties: Record<string, Record<string, unknown>>; required: string[] } {
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  for (const [name, spec] of Object.entries(def.params)) {
    const base: Record<string, unknown> =
      spec.type === 'string[]' ? { type: 'array', items: { type: 'string' }, description: spec.description } : spec.type === 'boolean' ? { type: 'boolean', description: spec.description } : { type: 'string', description: spec.description };
    if (spec.oneOf) base.enum = [...spec.oneOf];
    properties[name] = base;
    if (spec.required) required.push(name);
  }
  return { type: 'object', properties, required };
}

/** `jobs.po.quickReply`. */
export const commandIdOf = (id: PoActionId): string => `jobs.po.${id}`;
/** `jobs_poQuickReply` (the declared name); the reference name is `jobsPoQuickReply`. */
export const toolNameOf = (id: PoActionId): string => `jobs_po${id[0]!.toUpperCase()}${id.slice(1)}`;
export const toolReferenceOf = (id: PoActionId): string => `jobsPo${id[0]!.toUpperCase()}${id.slice(1)}`;
