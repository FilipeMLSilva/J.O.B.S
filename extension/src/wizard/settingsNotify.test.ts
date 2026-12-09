//

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { NOTIFY_TYPES } from '../notify/types.js';
import { buildSettingsHtml, KIND_GROUPS, renderRow } from './settingsHtml.js';
import { buildDefs, type SettingState, type SettingsStore } from './settingsModel.js';
import { agentsHarness, mechanismHarness } from '../ui/harness.js';
import { EXPOSED_MECHANISM } from '../mechanism/fixtures.js';
import { deriveMechanismView } from '../mechanism/model.js';

const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
const defs = buildDefs(pkg.contributes.configuration);
const store = (edited: Record<string, unknown> = {}): SettingsStore => ({
  read(key): SettingState {
    const def = defs.find((d) => d.key === key)!;
    return { value: key in edited ? edited[key] : def.schema.default, userSet: key in edited, overridden: false };
  },
  async write() {},
});
const html = buildSettingsHtml(defs, store({ 'jobs.notify.types.ci_passed': false }));
const section = html.split('id="g-notifications"')[1]!.split('</section>')[0]!;

test('the Notifications section opens with the VS Code notifications switch (2.5.5, default off), then the three tone switches, in the design\'s order, each with its dot and its "default on"', () => {
  const rows = [...section.matchAll(/<div class="(?:set|kset) setting[^"]*" data-key="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(rows.slice(0, 8), ['jobs.notify.vscodeNotifications', 'jobs.notify.toastNeedsYou', 'jobs.notify.updatesTrayOnly', 'jobs.notify.autonomousHistoryOnly', 'jobs.notify.holdWhileFocused', 'jobs.inbox.sound', 'jobs.notify.chimeWhileFocused', 'jobs.notify.coalesceSeconds']);
  assert.match(section, /Toasts by tone\. The tray always collects everything\./);
  assert.match(section.split('data-key="jobs.notify.vscodeNotifications"')[1]!.split('<div class="set setting')[0]!, /VS Code notifications[^]*default <span class="mono">off<\/span>/);
  const row = (key: string): string => section.split(`data-key="${key}"`)[1]!.split('<div class="set setting')[0]!;
  assert.match(row('jobs.notify.toastNeedsYou'), /<span class="pg-dot pg-ty"><\/span>Needs you toasts/);
  assert.match(row('jobs.notify.toastNeedsYou'), /class="pg-tgl on warn"/, 'the Needs you switch is the warm one');
  assert.match(row('jobs.notify.toastNeedsYou'), /default <span class="mono">on<\/span>/);
  assert.match(row('jobs.notify.updatesTrayOnly'), /<span class="pg-dot pg-tb"><\/span>Updates to the tray only/);
  assert.match(row('jobs.notify.updatesTrayOnly'), /Silent: the bell counts them\. Off lets them toast too\./);
  assert.match(row('jobs.notify.autonomousHistoryOnly'), /<span class="pg-dot pg-tn"><\/span>Autonomous history only/);
  assert.match(row('jobs.notify.holdWhileFocused'), /No toasts while the cockpit is focused/);
  assert.match(row('jobs.inbox.sound'), /Chime[^]*A soft tone with a toast\./);
  assert.match(row('jobs.notify.chimeWhileFocused'), /Chime even while the cockpit is focused/);
  assert.match(row('jobs.notify.chimeWhileFocused'), /default <span class="mono">off<\/span>/, 'a separate switch, default off');
  assert.match(row('jobs.notify.chimeWhileFocused'), /class="pg-tgl"/, 'off by default');
  assert.match(row('jobs.notify.coalesceSeconds'), /Group bursts/);
  assert.match(row('jobs.notify.coalesceSeconds'), /Merge notifications that arrive within this time\./);
  assert.match(row('jobs.notify.coalesceSeconds'), /<span class="pg-hint">seconds<\/span>/);
});

test('the 18 per-kind switches are folded under Advanced, by tone (6, 11, 1), two to a line, and say what off means', () => {
  const adv = section.split('<details class="pg-adv" id="notify-advanced">')[1]!.split('</details>')[0]!;
  assert.match(adv, /Advanced · one switch per kind/);
  assert.match(adv, /Off means the kind is not raised at all: not a toast, not in the tray\. 18 kinds\./);
  assert.match(adv, /data-adv-off>1 off</, 'the edited (CI passed) is counted');
  assert.match(adv, /Needs you · 6[^]*Updates · 12/);
  assert.doesNotMatch(adv, /J\.O\.B\.S did this/);
  const keys = [...adv.matchAll(/data-key="jobs\.notify\.types\.([a-z_]+)"/g)].map((m) => m[1]);
  assert.equal(keys.length, 18);
  assert.deepEqual([...keys].sort(), [...NOTIFY_TYPES].sort(), 'every kind has its switch');
  assert.deepEqual(KIND_GROUPS.map((g) => g.kinds.length), [6, 12]);
  assert.match(adv, /Review requested[^]*Changes requested[^]*CI failed[^]*Mentioned[^]*A phase is done \(run at a gate\)[^]*A run stopped/);
  assert.match(adv, /Background work finished/);
  assert.match(adv, /Autonomous action/);
  assert.match(adv, /data-key="jobs\.notify\.types\.ci_passed"[^>]*data-changed="1"[^]*?aria-checked="false"/, 'CI passed shows off');
  assert.equal((adv.match(/role="switch"/g) ?? []).length, 18, 'switches, not chips');
});

test('a per-kind switch is a settings row the host can swap by key, with a switch the page script toggles', () => {
  const def = defs.find((d) => d.key === 'jobs.notify.types.run_stopped')!;
  const row = renderRow(def, { value: false, userSet: true, overridden: false });
  assert.match(row, /^<div class="kset setting" data-key="jobs\.notify\.types\.run_stopped"/);
  assert.match(row, /A run stopped<\/span><button/);
  assert.match(row, /<button type="button" class="pg-tgl" role="switch" aria-checked="false"/);
  assert.match(html, /\.kset \.pg-tgl\[aria-checked="false"\]/, 'the "N off" counter follows the switches');
});

test('the Notifications nav count is the visible rows (the folded kinds do not count one by one)', () => {
  const nav = html.split('data-go="g-notifications"')[1]!.split('</button>')[0]!;
  const rows = defs.filter((d) => d.group === 'notifications' && !d.key.startsWith('jobs.notify.types.')).length;
  assert.match(nav, new RegExp(`<span class="n">${rows}</span>`));
  assert.equal(rows, 8, 'the VS Code notifications switch, then the seven rows of the design: three tone switches, the focus hold, the chime and its focused twin, the burst window (history length and the inbox poll are in Mechanism > Advanced)');
});

test('the policy settings are real settings: every one is in package.json with its markdownDescription, and the page lists every jobs.* key once', () => {
  for (const k of ['jobs.notify.toastNeedsYou', 'jobs.notify.updatesTrayOnly', 'jobs.notify.autonomousHistoryOnly', 'jobs.notify.holdWhileFocused', 'jobs.notify.chimeWhileFocused']) {
    assert.ok((pkg.contributes.configuration.properties[k].markdownDescription ?? '').length > 40, k);
    assert.equal((html.match(new RegExp(`data-key="${k}"`, 'g')) ?? []).length, 1, `${k} appears once`);
  }
  assert.equal(html.includes('data-key="jobs.notify.toasts"'), false, 'the 2.1 master switch is replaced');
});

// /M3: every declared jobs.* key is surfaced exactly once across Settings, the Agents screen and Mechanism > Advanced. A COMPOSITE key (an object edited through virtual rows, e.g.
// jobs.agents.slots) is surfaced through its virtual rows `data-key="<key>.<part>"`: its own `data-key="<key>"` must appear NOWHERE, its virtual rows on exactly ONE
// page, and no virtual row twice. A plain key is surfaced by `data-key="<key>"` once, in total.
const exactCount = (html: string, key: string): number => html.split(`data-key="${key}"`).length - 1;
const virtualKeys = (html: string, key: string): string[] =>
  html
    .split('data-key="')
    .slice(1)
    .map((part) => part.slice(0, part.indexOf('"')))
    .filter((k) => k.startsWith(`${key}.`));
export function surfacedCount(html: string, key: string): number {
  return exactCount(html, key) + virtualKeys(html, key).length;
}
export function notSurfacedOnce(keys: readonly string[], pages: readonly string[]): string[] {
  return keys.filter((k) => {
    const withRows = pages.filter((h) => virtualKeys(h, k).length > 0);
    const exact = pages.reduce((n, h) => n + exactCount(h, k), 0);
    if (withRows.length === 0) return exact !== 1; // a plain key: once in total
    const rows = virtualKeys(withRows[0]!, k);
    return exact !== 0 || withRows.length !== 1 || new Set(rows).size !== rows.length;
  });
}

test('every declared jobs.* key is surfaced exactly once across Settings, Agents and Mechanism (a composite key through its virtual rows)', () => {
  const keys = Object.keys(pkg.contributes.configuration.properties).filter((k: string) => k.startsWith('jobs.'));
  const pages = [html, agentsHarness(), mechanismHarness(deriveMechanismView(EXPOSED_MECHANISM))];
  assert.deepEqual(notSurfacedOnce(keys, pages), []);
  assert.ok(surfacedCount(pages[1]!, 'jobs.agents.slots') >= 7, 'jobs.agents.slots is surfaced through its seven Dev step rows');
  console.log(`surfaced: ${keys.length} declared jobs.* keys on exactly one page`);
});

test('the once-check is two-way: a planted unsurfaced key fails, and a key shown on two pages fails', () => {
  const keys = ['jobs.planted.nowhere'];
  const mech = mechanismHarness(deriveMechanismView(EXPOSED_MECHANISM));
  assert.deepEqual(notSurfacedOnce(keys, [html, agentsHarness(), mech]), ['jobs.planted.nowhere']);
  // An Advanced key drawn on Settings too fails, and a Settings key drawn in Advanced too fails; the real three pages pass
  assert.deepEqual(notSurfacedOnce(['jobs.models.summaryMaxChars', 'jobs.prs.ignore'], [html, agentsHarness(), mech]), []);
  assert.deepEqual(notSurfacedOnce(['jobs.models.summaryMaxChars'], [html + '<div data-key="jobs.models.summaryMaxChars"></div>', agentsHarness(), mech]), ['jobs.models.summaryMaxChars'], 'an Advanced key also on Settings');
  assert.deepEqual(notSurfacedOnce(['jobs.prs.ignore'], [html, agentsHarness(), mech + '<div data-key="jobs.prs.ignore"></div>']), ['jobs.prs.ignore'], 'a Settings key also in Advanced');
  assert.deepEqual(notSurfacedOnce(['jobs.models.summaryMaxChars'], [html, agentsHarness(), mech.replace(/data-key="jobs\.models\.summaryMaxChars"/g, 'data-key="x"')]), ['jobs.models.summaryMaxChars'], 'an Advanced key on no page');
  // ruling 10: the push/PR key is on Agents only; on Mechanism too, or on no page, fails
  const push = 'jobs.dev.allowPushAndPrWithoutAsking';
  assert.deepEqual(notSurfacedOnce([push], [html, agentsHarness(), mech]), [], 'the real pages pass');
  assert.deepEqual(notSurfacedOnce([push], [html, agentsHarness(), mech + `<div data-key="${push}"></div>`]), [push], 'also in Mechanism > Advanced');
  assert.deepEqual(notSurfacedOnce([push], [html, agentsHarness().replace(`data-key="${push}"`, 'data-key="x"'), mech]), [push], 'on no page');
  assert.deepEqual(notSurfacedOnce(['jobs.notify.toastNeedsYou'], [html, html]), ['jobs.notify.toastNeedsYou'], 'twice is not once');
  assert.deepEqual(notSurfacedOnce(['jobs.agents.slots'], [html]), ['jobs.agents.slots'], 'a composite key with no virtual row fails');
  // a composite key shown twice fails: its virtual rows on two pages, a virtual row repeated on one page, and its own key beside its rows
  const agents = agentsHarness();
  assert.deepEqual(notSurfacedOnce(['jobs.agents.slots'], [agents]), [], 'the real screen passes');
  assert.deepEqual(notSurfacedOnce(['jobs.agents.slots'], [agents, agents]), ['jobs.agents.slots'], 'rows on two pages');
  const row = '<div data-key="jobs.agents.slots.research"></div>';
  assert.deepEqual(notSurfacedOnce(['jobs.agents.slots'], [agents + row]), ['jobs.agents.slots'], 'one virtual row twice on one page');
  assert.deepEqual(notSurfacedOnce(['jobs.agents.slots'], [agents + '<div data-key="jobs.agents.slots"></div>']), ['jobs.agents.slots'], 'the composite key itself beside its rows');
});
