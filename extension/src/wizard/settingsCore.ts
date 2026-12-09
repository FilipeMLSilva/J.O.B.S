// C12: the host side of the settings page, free of `vscode` so a test can drive
// it with a fake store. One message in, at most one answer out.

import { IGNORE_KEYS, ITSM_FILTER_KEYS, MODEL_KEYS, previewText, renderRow, type SettingsExtras } from './settingsHtml.js';
import { reprobeText, type CopilotModelProbe } from './modelChoices.js';
import { applyEdit, type SettingDef, type SettingsStore } from './settingsModel.js';

export type SettingsAnswer = { type: 'row'; key: string; html: string } | { type: 'preview'; key: string; text: string } | { type: 'itsmSaved'; key: string; names: string[]; note?: string } | { type: 'openWizard' } | { type: 'configureChat' } | undefined;

export async function handleSettingsMessage(defs: readonly SettingDef[], store: SettingsStore, message: unknown, extras?: SettingsExtras): Promise<SettingsAnswer> {
  if (!message || typeof message !== 'object') return undefined;
  const msg = message as { type?: string; op?: string; key?: unknown; raw?: unknown };
  if (msg.type === 'openWizard') return { type: 'openWizard' };
  if (msg.type === 'configureChat') return { type: 'configureChat' };
  // The live preview under an ignore list: how many loaded items the text in the box would hide (nothing is saved).
  if (msg.type === 'ignorePreview' && typeof msg.key === 'string' && typeof msg.raw === 'string' && IGNORE_KEYS[msg.key]) {
    const list = IGNORE_KEYS[msg.key]!;
    const patterns = msg.raw.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    return { type: 'preview', key: msg.key, text: previewText(list, extras?.ignorePreview?.(list, patterns)) };
  }
  // The ITSM filter's Test (a real read: the count, or the error ServiceNow gives) and the saved ServiceNow filters of the person.
  if (msg.type === 'itsmTest' && typeof msg.key === 'string' && ITSM_FILTER_KEYS.has(msg.key)) {
    const raw = typeof msg.raw === 'string' ? msg.raw : '';
    if (!extras?.itsm) return { type: 'preview', key: msg.key, text: 'ServiceNow is not available here.' };
    return { type: 'preview', key: msg.key, text: msg.key === 'jobs.itsm.filterName' ? await extras.itsm.testName(raw) : await extras.itsm.test(raw) };
  }
  if (msg.type === 'itsmSaved' && typeof msg.key === 'string' && ITSM_FILTER_KEYS.has(msg.key)) {
    if (!extras?.itsm) return { type: 'itsmSaved', key: msg.key, names: [], note: 'ServiceNow is not available here.' };
    const r = await extras.itsm.saved();
    return { type: 'itsmSaved', key: msg.key, names: r.filters.map((f) => f.name), ...(r.note ? { note: r.note } : {}) };
  }
  if (msg.type !== 'edit' || typeof msg.key !== 'string' || (msg.op !== 'set' && msg.op !== 'reset')) return undefined;
  const def = defs.find((d) => d.key === msg.key);
  if (!def) return undefined;
  // A locked switch is not turned on from the page (its Reset, turning it off, still is)
  const lock = extras?.locks?.[def.key];
  if (lock && msg.op === 'set' && (msg.raw === true || msg.raw === 'true')) return { type: 'row', key: def.key, html: renderRow(def, store.read(def.key), { error: lock }, extras) };
  const outcome = await applyEdit(defs, store, msg.op === 'reset' ? { op: 'reset', key: msg.key } : { op: 'set', key: msg.key, raw: msg.raw });
  const draft = !outcome.ok && typeof msg.raw === 'string' ? msg.raw : undefined;
  return { type: 'row', key: def.key, html: renderRow(def, store.read(def.key), outcome.ok ? { saved: true } : { error: outcome.error, draft }, extras) };
}

/**
 * "Re-probe models": runs the probe again, remembers the answer in `extras` (so every later row render sees it), and answers with a fresh row for each of the
 * four model rows plus the one-line result. `vscode`-free: the probe is passed in.
 */
export async function handleReprobe(defs: readonly SettingDef[], store: SettingsStore, extras: SettingsExtras, probe: () => Promise<CopilotModelProbe>): Promise<({ type: 'row'; key: string; html: string } | { type: 'reprobe'; text: string })[]> {
  const before = extras.copilotModels;
  const after = await probe();
  extras.copilotModels = after;
  const rows = defs.filter((d) => MODEL_KEYS.test(d.key)).map((d) => ({ type: 'row' as const, key: d.key, html: renderRow(d, store.read(d.key), undefined, extras) }));
  return [...rows, { type: 'reprobe', text: reprobeText(before, after) }];
}
