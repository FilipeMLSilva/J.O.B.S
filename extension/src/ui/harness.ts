// The UI harness: renders every J.O.B.S webview's HTML for each state and
// theme, with no extension host. The tests (harness.test.ts) assert design
// rules on that HTML; capture.ts opens the same pages in a local headless
// browser. Never bundled into the extension (esbuild only follows imports
// from extension.ts, and src/** is excluded from the VSIX).

import { SONNET_BANNER } from '../models/claudeTier.js';
import { pathToFileURL } from 'node:url';
import * as path from 'node:path';
import { buildDecideHtml } from '../decide/webviewHtml.js';
import { buildQuestionHtml } from '../po/webviewHtml.js';
import { readFileSync } from 'node:fs';
import { buildSettingsHtml } from '../wizard/settingsHtml.js';
import { buildDefs, mechanismAdvancedDefs, type SettingDef, type SettingState, type SettingsStore } from '../wizard/settingsModel.js';
import { buildAgentsHtml, type AgentsInput } from '../wizard/agentsScreen.js';
import type { RosterMap } from '../roster/map.js';
import { buildWizardHtml } from '../wizard/webviewHtml.js';
import { wizardFixtureView } from '../wizard/wizardFixtures.js';
import { buildMechanismHtml, type MechanismSettings } from '../mechanism/html.js';
import type { MechanismView } from '../mechanism/model.js';
import { BUILT_IN_MECHANISM, EXPOSED_MECHANISM } from '../mechanism/fixtures.js';
import { deriveMechanismView } from '../mechanism/model.js';
import { buildFocus } from '../cockpit/focus.js';
import { startViewOf } from '../cockpit/startControl.js';
import { renderCockpit, type CockpitViewState } from '../cockpit/render.js';
import { renderRowMenu } from '../cockpit/rowMenu.js';
import { renderAsk } from '../cockpit/pageAsk.js';
import { RESEARCH_CANCELLED } from '../research/po/service.js';
import { PoEventBus } from '../po/actions/bus.js';
import { PoSurface } from '../po/cockpit/surface.js';
import type { ReadinessView } from '../po/cockpit/types.js';
import { createRig, LISTS } from '../po/create/fakes.js';
import { DEMO_NOW, demoDigest, demoEntries, demoQueue } from '../cockpit/notifyDemo.js';
import { trayOf, unreadCounts, wholeOf } from '../cockpit/notifyView.js';
import { buildQueue } from '../queue/states.js';
import { DEMO_DETAILS, DEMO_NOW as PO_NOW, demoCounts, demoSurface } from '../po/cockpit/demo.js';
import { demoWatch } from '../po/boards/demo.js';
import type { UiOptions } from './theme.js';

export type HarnessTheme = 'dark' | 'light';
export const HARNESS_THEMES: readonly HarnessTheme[] = ['dark', 'light'];

export const MEDIA_FONTS_DIR = path.resolve(__dirname, '..', '..', 'media', 'fonts');

export const HARNESS_NONCE = 'harness';
export const HARNESS_UI: UiOptions = {
  nonce: HARNESS_NONCE,
  cspSource: 'file:',
  fontBase: pathToFileURL(MEDIA_FONTS_DIR).toString(),
};

export interface HarnessView {
  /** File-name-safe id. */
  id: string;
  html: string;
  /** Messages the real host would post once the page says `ready`. */
  messages: unknown[];
  /** Page script run after the messages, for a state only a gesture reaches (a right-click menu). */
  after?: string;
}

const DECISIONS = {
  type: 'state',
  items: [
    {
      id: 'd1',
      payload: {
        id: 'd1',
        ticket_id: 'ABC-12',
        question: 'The rate limiter can live in the gateway or in the service. Which one?',
        context: 'Both are in the ticket. The service already has a Redis client.',
        options: [
          { label: 'In the service, reusing its Redis client', confidence: 0.72, recommended: true },
          { label: 'In the gateway, as middleware', confidence: 0.21, recommended: false },
          { label: 'Both, with the gateway as a coarse guard', confidence: 0.07, recommended: false },
        ],
      },
    },
  ],
};

const QUESTION = {
  type: 'question',
  progress: { answered: 1, total: 4 },
  question: {
    id: 'q2',
    prompt: 'Who is the story for?',
    context: 'The ticket says "users" but the docs name two roles.',
    options: [
      { label: 'Account owners', recommended: true, citation: { file: 'docs/roles.md', anchor: 'owners' } },
      { label: 'Invited members', recommended: false, citation: null },
    ],
  },
};

/** C12: the real package.json settings, with a few edited so the page shows its states. */
function settingsFixture(): { defs: SettingDef[]; store: SettingsStore } {
  const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8'));
  const defs = buildDefs(pkg.contributes.configuration);
  const edited: Record<string, unknown> = {
    'jobs.localDecisions.enabled': true,
    'jobs.agentPollIntervalSeconds': 90,
    'jobs.routing.repos': [{ name: 'acme/api', pathPrefixes: ['services/api/'], labels: ['backend'] }],
    // The states the Settings design shows (changed pills, a warm autonomy switch, a filled ignore list, per-repo checks, a note off).
    'jobs.jira.url': 'https://acme.atlassian.net',
    'jobs.jira.projectKey': 'ABC',
    'jobs.jira.user': 'alice-dev',
    'jobs.models.light': 'haiku-4.5',
    'jobs.models.development': 'sonnet-5.5',
    'jobs.models.plan': 'opus',
    'jobs.autonomous.skip.validation': true,
    'jobs.expose.enabled': true,
    'jobs.prs.ignore': ['author:dependabot', 'label:wip'],
    // The defaults, with one kind (CI passed) off, so the page shows its states.
    'jobs.notify.types.ci_passed': false,
    'jobs.checks.repos': { 'acme/widget-api': { lint: ['eslint .'], tests: [{ kind: 'unit', command: 'vitest run' }] }, 'acme/widget-ui': { lint: ['eslint src'], tests: [{ kind: 'unit', command: 'npm test' }] }, 'acme/widget-docs': {} },
  };
  const store: SettingsStore = {
    read(key): SettingState {
      const def = defs.find((d) => d.key === key)!;
      return { value: key in edited ? edited[key] : def.schema.default, userSet: key in edited, overridden: key === 'jobs.repo' };
    },
    async write() {},
  };
  return { defs, store };
}

export function settingsHarness(ui: UiOptions = HARNESS_UI): { html: string; keys: string[] } {
  const { defs, store } = settingsFixture();
  return { html: buildSettingsHtml(defs, store, ui), keys: defs.map((d) => d.key) };
}

/** Mechanism with its Advanced section drawn from the same real settings (the edited fixture values show the changed states). */
export function mechanismHarness(view: MechanismView, ui: UiOptions = HARNESS_UI): string {
  const { defs, store } = settingsFixture();
  const settings: MechanismSettings = { defs: mechanismAdvancedDefs(defs), store };
  return buildMechanismHtml(view, ui, settings);
}

/** The Agents screen: a pick at All, one repo with an override whose agent is gone (the yellow dot), one repo with nothing special. Invented data. */
export const AGENTS_FIXTURE_MAP: RosterMap = {
  version: 1,
  repos: {
    // `fallback: true` = J.O.B.S set the agent (no pick of the person's): the legacy `agent` is not an override. `acme/widget-old` is the older one-agent setting.
    'acme/widget-api': { agent: 'dev', source: 'default', signature: 's', mappedAt: '2026-11-01T00:00:00Z', fallback: true },
    'acme/widget-old': { agent: 'strict-reviewer', source: 'yours', signature: 's', mappedAt: '2026-11-01T00:00:00Z' },
    'acme/widget-ui': { agent: 'dev', source: 'default', signature: 's', mappedAt: '2026-11-01T00:00:00Z', fallback: true, slots: { review: { agent: 'ghost-reviewer' }, tests: { model: 'haiku-4.5' } } },
  },
};
export function agentsFixtureInput(over: Partial<AgentsInput> = {}): AgentsInput {
  return {
    mode: 'dev',
    all: { planning: { agent: 'lean-planner' }, tests: { model: 'haiku-4.5' } },
    map: AGENTS_FIXTURE_MAP,
    userAgents: ['lean-planner', 'strict-reviewer'],
    models: [{ id: 'opus-5.5', name: 'Opus 5.5' }, { id: 'sonnet-5.5', name: 'Sonnet 5.5' }, { id: 'haiku-4.5', name: 'Haiku 4.5' }],
    modelsNote: '3 Copilot models listed.',
    lane: { files: 12 },
    ...over,
  };
}
export function agentsHarness(ui: UiOptions = HARNESS_UI, input: AgentsInput = agentsFixtureInput()): string {
  const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8'));
  const defs = buildDefs(pkg.contributes.configuration);
  const edited: Record<string, unknown> = { 'jobs.autonomous.skip.docs': true, 'jobs.backlog.refineTypes': ['Story', 'Bug'] };
  const store: SettingsStore = {
    read(key): SettingState {
      const def = defs.find((d) => d.key === key)!;
      return { value: key in edited ? edited[key] : def.schema.default, userSet: key in edited, overridden: false };
    },
    async write() {},
  };
  return buildAgentsHtml(defs, store, ui, undefined, input);
}

/** The cockpit, once with a backlog ticket selected (story first, the Start control), once with a pull request that needs review, once on the Configuration section, once empty and narrow-form-ready. Invented data. */
export function cockpitHarness(ui: UiOptions = HARNESS_UI): { id: string; html: string; messages?: unknown[] }[] {
  const now = Date.parse('2026-10-18T12:00:00Z');
  const day = 86_400_000;
  const queue = buildQueue({
    now,
    me: { github: 'alice-dev', jira: 'alice-dev' },
    prs: [
      { repo: 'ghe.example.test/acme/widget-api', number: 7, title: 'Add retries', author: 'bob-dev', createdAt: new Date(now - 4 * day).toISOString(), draft: false, ci: 'passing', review: 'pending', merge: 'clean' },
      { repo: 'ghe.example.test/acme/widget-api', number: 9, title: 'Fix the cache', author: 'alice-dev', createdAt: new Date(now - day).toISOString(), draft: false, ci: 'failing', review: 'pending', merge: 'clean' },
    ],
    tickets: [
      { key: 'ABC-1', summary: 'Rate limiter for the gateway', status: 'To Do', assignee: null, reporter: 'rita', created: new Date(now - day).toISOString(), recent: 'added', labels: ['refine-by-devs'] },
      { key: 'ABC-2', summary: 'A very long summary that must never wrap inside the queue row however long it is', status: 'In Progress', assignee: 'alice-dev', reporter: 'rita' },
    ],
    runs: [
      { id: 'adhoc-1', title: 'x', status: 'running', adhoc: true, chat: 'Ad-Hoc #1' },
      { key: 'ABC-3', title: 'Pipeline run', status: 'waiting', gate: 'decision', stage: 'Commit', approvals: 1 },
    ],
    decisions: [{ id: 'dec-1', key: 'ABC-4', text: 'Pull request #9 is open for ABC-4, but Jira still says In Progress. Move ABC-4 to In Review.', kind: 'offer-review' }],
  });
  const top = { mode: 'dev' as const, sidecar: 'up' as const, autonomous: false, unread: 2, version: '2.0.0', running: 1, credits: '12 of 200 credits today', context: { text: '41k of 100k tokens (41%)', near: false } };
  const base: CockpitViewState = { queue, filter: 'all', query: '', showIgnored: false, top, now };
  const ticket = queue.items.find((i) => i.key === 'ABC-1')!;
  const prItem = queue.items.find((i) => i.key === '#7')!;
  const ticketFocus = buildFocus({ item: ticket, now, start: startViewOf('assign') });
  return [
    { id: 'cockpit-ticket', html: renderCockpit({ ...base, selected: ticket.id, focus: ticketFocus }, ui) },
    // The queue row's right-click menu, as the host answers the page's `row-menu` ask (seq 0: the page's first ask).
    { id: 'cockpit-row-menu', html: renderCockpit({ ...base, selected: ticket.id, focus: ticketFocus }, ui), messages: [{ type: 'row-menu', html: renderRowMenu(ticketFocus), x: 120, y: 160, seq: 0 }] },
    { id: 'cockpit-pr', html: renderCockpit({ ...base, selected: prItem.id, focus: buildFocus({ item: prItem, now }) }, ui) },
    { id: 'cockpit-config', html: renderCockpit({ ...base, config: true, configInfo: { changed: 5, expose: 'live', version: '2.2.0' }, top: { ...top, config: true } }, ui) },
    // With the Sonnet banner under the top bar (models/claudeTier.ts).
    { id: 'cockpit-empty', html: renderCockpit({ ...base, top: { ...top, modelBanner: SONNET_BANNER } }, ui) },
  ];
}

/**
 * The cockpit's notification states on the design's data (cockpit/notifyDemo.ts): the tray open over the queue (wide and with the row dots), the whole
 * view with the digest and a selected notification, and the two empty states. The same builders the panel calls, so a pair against design/2.2 differs only
 * where the implementation does.
 */
export function notifyCockpitHarness(ui: UiOptions = HARNESS_UI): { id: string; html: string }[] {
  const now = DEMO_NOW;
  const queue = demoQueue();
  const items = queue.items;
  const abc12 = items.find((i) => i.key === 'ABC-12')!;
  const pr45 = items.find((i) => i.key === '#45')!;
  const api = 'ghe.example.test/acme/api';
  // ABC-12 waits at Validation (the decision card of the design); PR #45, the person's own, has CI failing (its card).
  const record = {
    id: 'run:ABC-12', kind: 'run' as const, title: abc12.title, key: 'ABC-12', stage: 'Validation', status: 'waiting' as const, gate: 'validation', gateText: 'Validate the change to 2 files?', approvals: 1,
    gateFiles: [{ path: 'src/upstream/client.ts', added: 12, removed: 30 }, { path: 'package.json', added: 0, removed: 1 }], startedAt: now - 3_600_000, updatedAt: now - 360_000, branch: 'feature/ABC-12-remove-the-deprecated-request',
  };
  const prRow = {
    key: `${api}#45`, repo: api, number: 45, title: '[ABC-98] Trim the access log', author: 'alice-dev', url: 'https://ghe.example.test/acme/api/pull/45', ageDays: 1, headSha: 'abc1234', headRef: 'feature/ABC-98-trim-the-access-log', draft: false, ci: 'failing' as const,
    failingChecks: ['lint', 'unit'], review: 'approved' as const, pendingReviewers: [], merge: 'clean' as const, mine: true, reviewRequested: false, needsAttention: true, attention: ['CI failed'], changed: [],
  };
  const prStatus = { repo: api, number: 45, headSha: 'abc1234', ci: 'failing' as const, checks: [{ name: 'lint · no-unused-vars in src/log.ts:41', conclusion: 'failure' }, { name: 'unit · 1 of 212 tests', conclusion: 'failure' }, { name: 'build', conclusion: 'success' }], reviews: [{ user: 'jane-doe', state: 'APPROVED' }], merge: 'clean' as const, blockers: ['CI failed'] };
  const focus12 = buildFocus({ item: abc12, now, record: record as never, gate: { step: 'validation', title: 'Validate the change to 2 files?' } as never });
  const focus45 = buildFocus({ item: pr45, now, pr: prRow as never, prStatus: prStatus as never, ownPr: true });
  const trayEntries = demoEntries('tray');
  const wholeEntries = demoEntries('whole');
  const top = (list: typeof trayEntries): CockpitViewState['top'] => ({ mode: 'dev', sidecar: 'up', autonomous: true, autonomousCount: 1, unread: trayOf(list, items, now).items, version: '2.2.0', running: 0 });
  const baseFor = (list: typeof trayEntries): CockpitViewState => ({ queue, filter: 'all', query: '', showIgnored: false, top: top(list), now, unread: unreadCounts(list) });
  const seen = wholeEntries.find((e) => e.item.endsWith('#45'))!;
  const whole = (list: typeof trayEntries, selected?: string): NonNullable<CockpitViewState['nview']> => ({ model: wholeOf(list, items, { filter: 'all', query: '', ...(selected ? { selected } : {}) }, now), digest: demoDigest(list), historyDays: 30 });
  const allRead = trayEntries.map((e) => ({ ...e, read: true }));
  return [
    { id: 'cockpit-tray', html: renderCockpit({ ...baseFor(trayEntries), selected: abc12.id, focus: focus12, top: { ...top(trayEntries), tray: true }, tray: trayOf(trayEntries, items, now) }, ui) },
    {
      id: 'cockpit-whole',
      html: renderCockpit(
        {
          ...baseFor(wholeEntries),
          selected: pr45.id,
          focus: focus45,
          nview: whole(wholeEntries, seen.id),
          notifFocus: { lines: seen.lines.map((text, i) => ({ at: ['14:06', '14:09', '14:11'][i] ?? '', text })), read: 3 },
        },
        ui,
      ),
    },
    // The two narrow states of the design: the item was opened and Back returned to the list, so the row is still the selected one and the Focus column is not shown.
    { id: 'cockpit-tray-narrow', html: renderCockpit({ ...baseFor(trayEntries), selected: abc12.id, focus: focus12, top: { ...top(trayEntries), tray: true }, tray: trayOf(trayEntries, items, now) }, ui).replace('<body class="cockpit show-focus', '<body class="cockpit') },
    {
      id: 'cockpit-whole-narrow',
      html: renderCockpit({ ...baseFor(wholeEntries), selected: pr45.id, focus: focus45, nview: whole(wholeEntries, seen.id), notifFocus: { lines: [], read: 3 } }, ui).replace('<body class="cockpit show-focus', '<body class="cockpit'),
    },
    { id: 'cockpit-tray-empty', html: renderCockpit({ ...baseFor(allRead), top: { ...top(allRead), tray: true }, tray: trayOf(allRead, items, now) }, ui) },
    { id: 'cockpit-whole-empty', html: renderCockpit({ ...baseFor([]), top: top([]), nview: { model: wholeOf([], items, { filter: 'all', query: '' }, now), historyDays: 30 } }, ui) },
  ];
}

/**
 * The PO cockpit on the design frames' data (po/cockpit/demo.ts): the Overview, a developer question, a change by someone, a researching ticket, a
 * ticket in the Watching group, and the bell tray over the Overview. The same renderers the panel calls, in the Dev page (cockpit/render.ts) with the mode PO.
 */
/** A backlog ticket's "Ready to develop?" list as the research engine reads it: open lines (red dot) with their way to close it, held lines (green). */
const HARNESS_READINESS: ReadinessView = {
  ready: false,
  research: 'run',
  lines: [
    { id: 'intent', label: 'What and Why confirmed by you', state: 'open', detail: 'Why is missing or too thin to say anything. Only you can confirm What and Why: research can suggest, never write them.' },
    { id: 'research', label: 'Research done on the current text', state: 'open', detail: 'Research has not run. Run it, or skip it.' },
    // The longest check title, so the panel's narrowest width is measured with it ("the text is crossing the borders")
    { id: 'edge-cases', label: 'Every edge case settled, or with the developers', state: 'open', detail: '2 edge cases are not settled. Settle them, or tag Refine by Devs.' },
    { id: 'blockers', label: 'No open blocker', state: 'ok', detail: 'Research found no blocker.' },
    { id: 'classification', label: 'Classification set', state: 'ok', detail: 'It is set.' },
  ],
};

/** The right-click on the first board card, as the person does it (the PO board's menu is drawn by the page itself). */
const OPEN_CARD_MENU = "const c = document.querySelector('.bcard[data-open-act=\"po-watch\"]'); if (c) { const r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 12 })); }";

/** The question research asks before it reads the code, in the page (the person: a modal with 20 buttons is "ugly and not scalable"). */
const REPO_ASK = renderAsk({
  id: 'ask1',
  spec: {
    kind: 'pick',
    key: 'SHOP-70',
    title: 'Which repositories does SHOP-70 change?',
    detail: 'Research reads the code of the ones you tick. The likely ones are ticked.',
    multi: true,
    done: 'Research these',
    search: 'Search the repositories',
    likely: ['shop-web', 'shop-api'],
    options: ['shop-web', 'shop-api', 'shop-auth', 'shop-mobile', 'shop-devops', 'shop-shared-utilities', 'shop-redis-socket', 'shop-ios-tools'].map((id) => ({ id, label: id })),
  },
});
const OPEN_CLASS_PICKER = `const b = document.querySelector('[data-cpick$=":labels"] .pick'); if (b) b.click();`;
export function poCockpitHarness(ui: UiOptions = HARNESS_UI): { id: string; html: string; after?: string }[] {
  const top = { mode: 'po' as const, sidecar: 'up' as const, autonomous: true, autonomousCount: 2, unread: 5, version: '2.3.0', running: 0 };
  const states: [string, string | undefined, boolean][] = [
    ['po-overview', undefined, false],
    ['po-reply', 'needs-you:BILL-14', false],
    ['po-change', 'needs-you:SHOP-33', false],
    ['po-agent', 'running:SHOP-47', false],
    ['po-watching', 'watching:SHOP-70', false],
    ['po-tray', undefined, true],
    ['po-boards', undefined, false],
    ['po-board', undefined, false],
    ['po-board-menu', undefined, false],
    // A backlog ticket in the focus: its header, chips, lifecycle bar, the "Ready to develop?" card, then its Classification tab.
    ['po-ticket', 'watching:SHOP-70', false],
    ['po-ticket-class', 'watching:SHOP-70', false],
    // The Classification's Labels dropdown open on the page (the list under the field, its search, the ticked checkboxes, Apply).
    ['po-ticket-class-open', 'watching:SHOP-70', false],
    // A question asked in the page (which repositories research reads) over the ticket, whose research row says a research was cancelled
    ['po-ticket-ask', 'watching:SHOP-70', false],
  ];
  return states.map(([id, sel, tray]) => {
    const boards = id === 'po-boards' || id.startsWith('po-board');
    const d = demoSurface(boards ? { watch: demoWatch(PO_NOW) } : {});
    if (id.startsWith('po-board-') || id === 'po-board') void d.surface.handle({ act: 'po-watch', data: 'open', id: '1' });
    d.surface.seedCounts(demoCounts());
    d.surface.viewChanged();
    d.surface.select(sel);
    const key = sel?.split(':')[1];
    if (key && DEMO_DETAILS[key]) d.surface.seedDetail(key, { ...DEMO_DETAILS[key](), ...(id.startsWith('po-ticket') ? { readiness: id === 'po-ticket-ask' ? { ...HARNESS_READINESS, researchNote: RESEARCH_CANCELLED } : HARNESS_READINESS } : {}) });
    if (id.startsWith('po-ticket-class')) void d.surface.handle({ act: 'po-tab', data: 'class' });
    const state = { queue: buildQueue({ now: PO_NOW, me: { github: 'a', jira: 'a' }, prs: [], tickets: [], runs: [], decisions: [] }), filter: 'all' as const, query: '', showIgnored: false, top: { ...top, tray }, now: PO_NOW };
    return { id: `cockpit-${id}`, html: renderCockpit({ ...state, ...(tray ? { tray: { items: 1, lines: [{ itemId: 'needs-you:BILL-14', entryId: 'e1', entryIds: ['e1'], key: 'BILL-14', what: 'G. Hopper asks', dot: 'yellow', age: '9m' }] } } : {}), po: { queue: d.surface.queueHtml(), focus: (id === 'po-ticket-ask' ? REPO_ASK : '') + d.surface.focusHtml(), wide: d.surface.wide() } }, ui), ...(id === 'po-board-menu' ? { after: OPEN_CARD_MENU } : id === 'po-ticket-class-open' ? { after: OPEN_CLASS_PICKER } : {}) };
  });
}

/**
 * The PO pages that are reached through the tracker's own (async) flow, on the Create fakes (po/create/fakes.ts): New ticket's source step, a draft
 * in the Create view (Title written, What and Why waiting for the person's Confirm, the rest To fill, the "What's left" bar; and further on, with the Definition
 * of Ready folded into the bar), and a batch on its Split step.
 */
export async function poFlowHarness(ui: UiOptions = HARNESS_UI): Promise<HarnessView[]> {
  const make = (over: Partial<ConstructorParameters<typeof PoSurface>[0]> = {}) => {
    const rig = createRig();
    const view = { needsYou: [], running: [], watching: [], needYouCount: 0, watchingCount: 0, needsSetup: false };
    const confirm = async (): Promise<boolean> => true;
    const lists = { peek: () => LISTS, read: async () => LISTS };
    const surface = new PoSurface({
      registry: rig.create,
      confirm,
      refresh: async () => ({ ran: true as const, view }),
      view: () => view,
      detail: async () => undefined,
      counts: async () => ({ counts: {}, names: { SHOP: 'checkout' }, failed: {}, at: 1 }),
      projects: () => ['SHOP', 'BILL'],
      events: new PoEventBus(),
      isCollapsed: () => false,
      setCollapsed: () => undefined,
      focused: () => true,
      now: () => 4_000,
      changed: () => undefined,
      create: { registry: rig.create, tickets: rig.service, lists, confirm, projectName: () => 'checkout' },
      batch: { registry: rig.create, batches: rig.batches, lists, confirm, projectName: () => 'checkout' },
      localCreations: () => rig.creations.list(),
      localDrafts: () => rig.combined.all(),
      ...over,
    });
    return { rig, surface };
  };
  const top = { mode: 'po' as const, sidecar: 'up' as const, autonomous: false, unread: 0, version: '2.5.4', running: 0 };
  const page = (s: PoSurface): string =>
    renderCockpit({ queue: buildQueue({ now: 4_000, me: { github: 'a', jira: 'a' }, prs: [], tickets: [], runs: [], decisions: [] }), filter: 'all', query: '', showIgnored: false, top, now: 4_000, po: { queue: s.queueHtml(), focus: s.focusHtml(), wide: s.wide() } }, ui);

  const source = make();
  await source.surface.handle({ act: 'po-new-batch' });
  // New ticket's one Draft button has read a pasted list: "This looks like 3 tickets" with Keep as one beside it
  const decided = make();
  await decided.surface.handle({ act: 'po-new-batch' });
  await decided.surface.handle({ act: 'po-batch', data: 'src-draft', text: '- Checkout button does nothing on Safari 17\n- Discount code accepted twice\n- Typo in shipping banner' });

  const create = make();
  await create.surface.handle({ act: 'po-new', data: 'SHOP' });
  await create.surface.handle({ act: 'po-draft-save', data: 'title', text: 'Keep a guest basket for 7 days' });
  await create.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Guests keep their basket for 7 days.' });
  await create.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost when a guest comes back later.' });

  // Further on: What, Why and Title done (closed on their value), one criterion, two suggested edge cases to mark, a priority; the Definition of
  // Ready's research and duplicate lines open (the strip's one "Ready to develop?" line), its edge-case line the chip's tooltip
  const mid = make({
    readiness: async () => ({
      ready: false,
      research: 'run' as const,
      lines: [
        { id: 'intent', label: 'What and Why confirmed by you', state: 'ok' as const, detail: 'You confirmed them.' },
        { id: 'research', label: 'Research done on the current text', state: 'open' as const, detail: 'Research has not run. Run it, or skip it.' },
        { id: 'duplicates', label: 'No unresolved duplicate or already-built', state: 'open' as const, detail: 'SHOP-12 Guest basket. Decide: it is a duplicate, it is different (overrule with a reason), or change the ticket.' },
        { id: 'edge-cases', label: 'Every edge case settled, or with the developers', state: 'open' as const, detail: '2 edge cases are not settled. Settle them, or tag Refine by Devs.' },
      ],
    }),
  });
  await mid.surface.handle({ act: 'po-new', data: 'SHOP' });
  await mid.surface.handle({ act: 'po-draft-save', data: 'title', text: 'Keep a guest basket for 7 days' });
  await mid.surface.handle({ act: 'po-draft-save', data: 'what', text: 'Guests keep their basket for 7 days.' });
  await mid.surface.handle({ act: 'po-draft-save', data: 'why', text: 'Orders are lost when a guest comes back later.' });
  await mid.surface.handle({ act: 'po-draft', data: 'confirm' });
  await mid.surface.handle({ act: 'po-draft', data: 'acc-add', text: 'Given a guest, when they come back within 7 days, then the basket is the same.' });
  mid.rig.model.answer = () => '{"edgeCases": [{"text": "A guest signs in on another device.", "leaning": "settled"}, {"text": "An item goes off sale after day 3.", "leaning": "inconclusive"}]}';
  await mid.surface.handle({ act: 'po-draft', data: 'propose', id: 'edgeCases' });
  await mid.surface.handle({ act: 'po-draft', data: 'pick-priority', id: 'High' });
  mid.surface.focusHtml();
  await new Promise((r) => setTimeout(r, 0));

  // The draft ready to create (Create ticket the header's primary, the line under it says what it writes), and a Suggest running (its button
  // spinning, the section's progress line, the step running in the bar)
  const ready = make();
  await ready.surface.handle({ act: 'po-new', data: 'SHOP' });
  for (const [f, t] of [['title', 'Keep a guest basket for 7 days'], ['what', 'Guests keep their basket for 7 days.'], ['why', 'Orders are lost when a guest comes back later.']] as const) await ready.surface.handle({ act: 'po-draft-save', data: f, text: t });
  await ready.surface.handle({ act: 'po-draft', data: 'confirm' });
  await ready.surface.handle({ act: 'po-draft', data: 'acc-add', text: 'Given a guest, when they come back within 7 days, then the basket is the same.' });
  await ready.surface.handle({ act: 'po-draft', data: 'edge-none', id: 'on' });
  await ready.surface.handle({ act: 'po-draft', data: 'pick-priority', id: 'High' });
  const readyHtml = page(ready.surface);
  const busy = make();
  await busy.surface.handle({ act: 'po-new', data: 'SHOP' });
  for (const [f, t] of [['what', 'Guests keep their basket for 7 days.'], ['why', 'Orders are lost when a guest comes back later.']] as const) await busy.surface.handle({ act: 'po-draft-save', data: f, text: t });
  await busy.surface.handle({ act: 'po-draft', data: 'confirm' });
  const running = busy.surface.handle({ act: 'po-draft', data: 'propose', id: 'accs' });
  const busyHtml = page(busy.surface);
  await running;

  // A Defect on the single page: the same section cards, its own sections
  const defect = make();
  await defect.surface.handle({ act: 'po-new', data: 'SHOP' });
  await defect.surface.handle({ act: 'po-draft', data: 'set-type', id: 'Defect' });
  await defect.surface.handle({ act: 'po-draft-save', data: 'title', text: 'Order email misses the VAT line' });
  await defect.surface.handle({ act: 'po-draft-save', data: 'what', text: 'The order confirmation email has no VAT line.' });
  await defect.surface.handle({ act: 'po-draft', data: 'step-add', text: 'Place an order as a guest' });
  await defect.surface.handle({ act: 'po-draft', data: 'step-add', text: 'Open the confirmation email' });
  await defect.surface.handle({ act: 'po-draft-save', data: 'df-expected', text: 'A VAT line under the total.' });
  await defect.surface.handle({ act: 'po-draft', data: 'pick-severity', id: 'Major' });
  defect.surface.focusHtml();
  await new Promise((r) => setTimeout(r, 0));

  const batch = make();
  const lines = ['Checkout button does nothing on Safari 17', 'Discount code accepted twice', 'Basket empties after login on Android app', 'Typo in shipping banner'];
  await batch.rig.create.invoke('newBatch', { text: lines.join('\n'), label: 'QA report, sprint 14' }, { origin: 'panel' });
  batch.surface.select('running:Batch #1');
  // Further on: the type chosen (Story), Why answered for three, one ticked, one row open on the single page's sections, Labels shared
  const batchOpen = make();
  await batchOpen.rig.create.invoke('newBatch', { text: lines.join('\n'), label: 'QA report, sprint 14', from: 'K. Johnson' }, { origin: 'panel' });
  batchOpen.surface.select('running:Batch #1');
  await batchOpen.surface.handle({ act: 'po-batch', data: 'type', id: 'Story', ids: ['Ticket #1', 'Ticket #2', 'Ticket #3', 'Ticket #4'] });
  await batchOpen.surface.handle({ act: 'po-batch', data: 'answer', id: 'why', text: 'Customers cannot pay, so orders are lost.', ids: ['Ticket #1', 'Ticket #2', 'Ticket #4'] });
  await batchOpen.surface.handle({ act: 'po-batch', data: 'tick', id: 'Ticket #1' });
  await batchOpen.surface.handle({ act: 'po-batch', data: 'row', id: 'Ticket #2' });
  await batchOpen.surface.handle({ act: 'po-batch', data: 'pick-labels', id: 'basket' });
  // The shared Epic picker open in the side panel: its list floats over the page (nothing in the panel moves)
  await batchOpen.surface.handle({ act: 'po-batch', data: 'pick-open', id: 'epic' });
  batchOpen.surface.focusHtml();
  await new Promise((r) => setTimeout(r, 0));

  return [
    { id: 'cockpit-po-new-source', html: page(source.surface), messages: [] },
    { id: 'cockpit-po-new-source-decided', html: page(decided.surface), messages: [] },
    { id: 'cockpit-po-create', html: page(create.surface), messages: [] },
    { id: 'cockpit-po-create-mid', html: page(mid.surface), messages: [] },
    { id: 'cockpit-po-create-ready', html: readyHtml, messages: [] },
    { id: 'cockpit-po-create-busy', html: busyHtml, messages: [] },
    { id: 'cockpit-po-create-defect', html: page(defect.surface), messages: [] },
    { id: 'cockpit-po-batch', html: page(batch.surface), messages: [] },
    { id: 'cockpit-po-batch-open', html: page(batchOpen.surface), messages: [] },
  ];
}

/** Every view. */
export function harnessViews(ui: UiOptions = HARNESS_UI): HarnessView[] {
  return [
    { id: 'mechanism-exposed', html: mechanismHarness(deriveMechanismView(EXPOSED_MECHANISM), ui), messages: [] },
    { id: 'mechanism-built-in', html: mechanismHarness(deriveMechanismView(BUILT_IN_MECHANISM), ui), messages: [] },
    { id: 'decide', html: buildDecideHtml(ui), messages: [DECISIONS] },
    { id: 'po-question', html: buildQuestionHtml(ui), messages: [QUESTION] },
    { id: 'wizard-fresh', html: buildWizardHtml(ui, wizardFixtureView('fresh')), messages: [] },
    { id: 'wizard', html: buildWizardHtml(ui, wizardFixtureView('partial')), messages: [] },
    { id: 'wizard-g-scan', html: buildWizardHtml(ui, wizardFixtureView('g-scan')), messages: [] },
    { id: 'wizard-g-probe', html: buildWizardHtml(ui, wizardFixtureView('g-probe')), messages: [] },
    { id: 'wizard-g-handover', html: buildWizardHtml(ui, wizardFixtureView('g-handover')), messages: [] },
    { id: 'wizard-g-verify', html: buildWizardHtml(ui, wizardFixtureView('g-verify')), messages: [] },
    { id: 'wizard-g-hand', html: buildWizardHtml(ui, wizardFixtureView('g-hand')), messages: [] },
    { id: 'wizard-done', html: buildWizardHtml(ui, wizardFixtureView('done')), messages: [] },
    { id: 'settings', html: settingsHarness(ui).html, messages: [] },
    { id: 'agents-screen', html: agentsHarness(ui), messages: [] },
    { id: 'agents-screen-healthy', html: agentsHarness(ui, agentsFixtureInput({ all: {}, map: { version: 1, repos: { 'acme/widget-api': AGENTS_FIXTURE_MAP.repos['acme/widget-api']! } }, lane: {} })), messages: [] },
    ...cockpitHarness(ui).map((v) => ({ messages: [], ...v })),
    ...notifyCockpitHarness(ui).map((v) => ({ ...v, messages: [] })),
    ...poCockpitHarness(ui).map((v) => ({ ...v, messages: [] })),
  ];
}

/** Every view, the async PO flows included (capture and the real-page contrast check). */
export async function allHarnessViews(ui: UiOptions = HARNESS_UI): Promise<HarnessView[]> {
  return [...harnessViews(ui), ...(await poFlowHarness(ui))];
}

const VSCODE_STUB =
  'window.acquireVsCodeApi = () => { let s; return { postMessage() {}, getState: () => s, setState: (v) => { s = v; } }; };';

/** The page as a browser shows it for `theme`: VS Code's body class, a stub of
 * the webview API, and the host's messages replayed after the page's own script ran. */
export function harnessPage(view: HarnessView, theme: HarnessTheme): string {
  const cls = `vscode-${theme}`;
  let html = view.html;
  html = /<body class="([^"]*)">/.test(html)
    ? html.replace(/<body class="([^"]*)">/, `<body class="$1 ${cls}">`)
    : html.replace('<body>', `<body class="${cls}">`);
  html = html.replace(/(<body[^>]*>)/, `$1\n<script nonce="${HARNESS_NONCE}">${VSCODE_STUB}</script>`);
  const replay = [...view.messages.map((m) => `window.postMessage(${JSON.stringify(m).replace(/</g, '\u003c')}, '*');`), ...(view.after ? [`setTimeout(() => { ${view.after} }, 0);`] : [])].join('\n');
  return html.replace('</body>', `<script nonce="${HARNESS_NONCE}">${replay}</script>\n</body>`);
}
