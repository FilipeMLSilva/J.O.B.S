// UI: the "I notice" cards on the Setup screen (design/2.5.1/notice/NOTES.md). `vscode`-free: the host's pieces (the modal, the store, the command that opens
// the configurator chat) come in as ports, so the tests drive the real message entry (WizardController.handle) without an editor.
//
// Two halves:
//   renderNoticeSection   pure: (cards, not-recognised lines, expanded ids, notes) -> the section's markup. Hooked into renderWizardBody (wizardRender.ts), so
//                         buildWizardHtml serves it and the Setup page and the tests render the very same markup.
//   NoticeCards           the state and the acts behind the buttons. It reads the SAME scan (knowledge/notice.ts scanRepo) and the SAME memory
//                         (knowledge/noticeMemory.ts `pending`) the chat tools (lmtools/noticeTools.ts) read, so the screen and the chat never disagree.
// Configure now takes the configurator's own write path: `writeVerdict` (configRules.ts), a modal that shows the exact write, `applyEdit` (settingsModel.ts), a
// read-back of the store, and only then `configured` in the memory (what `jobs_noticeAnswer` demands of the chat).

import { writeVerdict } from '../lmtools/configRules.js';
import type { NoticePorts } from '../lmtools/noticeTools.js';
import { holdsProposed, scanRepo, type Notice, type NotRecognisedLine } from '../knowledge/notice.js';
import { repoFilesOf } from '../knowledge/noticeFs.js';
import { NoticeMemory, type NoticeAnswer } from '../knowledge/noticeMemory.js';
import { applyEdit, unregisteredText, type SettingDef, type SettingsStore } from './settingsModel.js';

// --- the data the section is drawn from -----------------------------------------------------------------------------------------

export interface NoticeCardData {
  /** The roster name of the repository (`owner/name`). */
  repo: string;
  notice: Notice;
}

export interface NotRecognisedData {
  repo: string;
  line: NotRecognisedLine;
}

export interface NoticesState {
  cards: NoticeCardData[];
  notRecognised: NotRecognisedData[];
  /** The `data-arg` of every card that is open (More info). Every card starts collapsed. */
  expanded: string[];
  /** A short answer under a card (a refusal's reason, "Nothing was written."), by the card's `data-arg`. */
  notes?: Record<string, string>;
}

/** `<repoKey>|<notice id>` (the card), or `<repoKey>|<kind>:<name>` (a not-recognised row). Neither the id nor the name holds a `|`. */
export const noticeArg = (repo: string, id: string): string => `${repo}|${id}`;

function splitArg(arg: string | undefined): { repo: string; id: string } | undefined {
  if (!arg) return undefined;
  const at = arg.lastIndexOf('|');
  return at > 0 && at < arg.length - 1 ? { repo: arg.slice(0, at), id: arg.slice(at + 1) } : undefined;
}

// --- render -----------------------------------------------------------------------------------------------------------------------

// A copy of wizardRender.ts `esc` (that file imports this one, so it cannot be imported back without a require cycle).
function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const shortOf = (repo: string): string => repo.split('/').pop() || repo;

/** The engine's `**x**` marks become `<strong>x</strong>`; everything else is escaped. */
function titleHtml(title: string): string {
  return esc(title).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

/** The card's one sentence: the engine's question without the bracketed answers and without the evidence parenthesis. */
export function questionOf(n: Notice): string {
  let q = n.question.replace(/\s*\[Configure now\].*$/, '');
  const whole = ` (${n.evidence.join('; ')})`;
  q = q.includes(whole) ? q.replace(whole, '') : q.replace(/\s*\([^)]*\)/, '');
  return q.trim();
}

/** This repository's entry of the proposed `jobs.checks.repos`: its key as the person wrote it (the engine keeps an existing spelling), else the repo's own. */
function proposedSuite(n: Notice, repo: string): { kind?: string; command?: string; framework?: string; build?: string; device?: boolean; specs?: string } | undefined {
  const v = n.proposed.value;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const map = v as Record<string, unknown>;
  const want = repo.trim().toLowerCase();
  const tail = (s: string): string => s.trim().toLowerCase().split('/').filter(Boolean).slice(-2).join('/');
  const key = Object.keys(map).find((k) => k === repo) ?? Object.keys(map).find((k) => k.trim().toLowerCase() === want) ?? Object.keys(map).find((k) => tail(k) === tail(repo));
  const entry = key !== undefined ? (map[key] as { tests?: unknown } | undefined) : undefined;
  const tests = entry && Array.isArray(entry.tests) ? entry.tests : [];
  return tests.length > 0 ? (tests[tests.length - 1] as ReturnType<typeof proposedSuite>) : undefined;
}

/** The rows of "What Configure now writes": label and value, in the order of the board. Absent fields are skipped. */
export function previewRows(n: Notice, repo: string): { label: string; value: string }[] {
  const s = proposedSuite(n, repo);
  const rows: { label: string; value: string }[] = [{ label: 'Setting', value: n.proposed.key }, { label: 'Repository', value: repo }];
  if (!s) return rows;
  if (s.framework || s.kind) rows.push({ label: 'Suite', value: s.framework ? (s.kind ? `${s.framework} (${s.kind})` : s.framework) : String(s.kind) });
  if (s.command) rows.push({ label: 'Command', value: s.command });
  if (s.build) rows.push({ label: 'Build first', value: s.build });
  if (typeof s.device === 'boolean') rows.push({ label: 'Needs a device', value: s.device ? 'yes, a simulator or emulator' : 'no' });
  if (s.specs) rows.push({ label: 'Specs', value: s.specs });
  return rows;
}

function btn(control: string, arg: string, cls: string, label: string, extra = ''): string {
  return `<button type="button" class="${cls}" data-control="${control}" data-arg="${esc(arg)}" data-key="c:${control}:${esc(arg)}"${extra}>${esc(label)}</button>`;
}

function card(d: NoticeCardData, open: boolean, note: string | undefined): string {
  const n = d.notice;
  const arg = noticeArg(d.repo, n.id);
  const base = `${slug(n.id)}-${slug(d.repo)}`;
  const more = `n-${base}-more`;
  const evidence = n.evidence.map((e) => `<li class="pg-vrow wz-find"><span class="pg-dot pg-ty"></span><span class="nm">Found</span><span class="dt">${esc(e)}</span></li>`).join('');
  const rows = previewRows(n, d.repo).map((r) => `<dt>${esc(r.label)}</dt><dd>${esc(r.value)}</dd>`).join('');
  return [
    `<article class="pg-panel wz-open need wz-nc" data-notice="${esc(n.id)}" data-repo="${esc(d.repo)}" aria-labelledby="h-n-${base}">`,
    `<h3 class="wz-title" id="h-n-${base}" tabindex="-1">${titleHtml(n.title)}</h3>`,
    `<p class="wz-nq">${esc(questionOf(n))}</p>`,
    `<div class="wz-actions">`,
    btn('noticeConfigure', arg, 'pg-btn pg-btnp', 'Configure now'),
    btn('noticeNotNow', arg, 'pg-btn', 'Not now'),
    btn('noticeNever', arg, 'pg-btn pg-ghost', 'Never for this repo'),
    btn('noticeMore', arg, 'pg-btn pg-ghost wz-nmore', open ? 'Less info' : 'More info', ` aria-expanded="${open ? 'true' : 'false'}" aria-controls="${more}"`),
    `</div>`,
    note ? `<p class="wz-note" role="alert">${esc(note)}</p>` : '',
    `<div class="wz-nmoreb" id="${more}"${open ? '' : ' hidden'}>`,
    `<ul class="wz-rows" aria-label="Evidence">${evidence}</ul>`,
    `<div class="wz-preview" role="group" aria-label="What Configure now writes"><h4>What Configure now writes</h4><dl class="wz-kv">${rows}</dl><p class="wz-note">Nothing is saved before you press Configure now. The write is shown for approval first.</p></div>`,
    `</div>`,
    `</article>`,
  ].join('');
}

/** The engine's line without "Not recognised: " and "Next step: Add by hand.", a language line reshaped to "4 source files, no unit-test runner ...". */
export function notRecognisedDetail(line: NotRecognisedLine): string {
  let t = line.line.replace(/^Not recognised:\s*/, '').replace(/\s*Next step: Add by hand\.?$/, '');
  t = t.replace(/^.+? \((\d+ source files?)\) has no unit-test runner/, '$1, no unit-test runner');
  return t.replace(/\.$/, '');
}

function notRecognisedRow(d: NotRecognisedData): string {
  const arg = noticeArg(d.repo, `${d.line.kind}:${d.line.name}`);
  return `<li class="pg-vrow wz-find"><span class="pg-dot pg-tn"></span><span class="nm">${esc(`${shortOf(d.repo)} · ${d.line.name}`)}</span><span class="dt">${esc(notRecognisedDetail(d.line))}</span><span class="pg-pill pg-tn">Not recognised</span>${btn('noticeAddByHand', arg, 'pg-btn', 'Add by hand')}</li>`;
}

/** The section between the last step and the Expose Mechanism row. Nothing at all (no empty section) when there is no card and no not-recognised line. */
export function renderNoticeSection(state: NoticesState | undefined): string {
  if (!state || (state.cards.length === 0 && state.notRecognised.length === 0)) return '';
  const open = new Set(state.expanded);
  const cards = state.cards.map((d) => card(d, open.has(noticeArg(d.repo, d.notice.id)), state.notes?.[noticeArg(d.repo, d.notice.id)])).join('');
  const rest =
    state.notRecognised.length > 0
      ? `<div class="pg-panel wz-open" role="group" aria-label="Not recognised"><div class="pg-lbl">Not recognised · ${state.notRecognised.length}</div><ul class="wz-rows">${state.notRecognised.map(notRecognisedRow).join('')}</ul></div>`
      : '';
  return `<section class="wz-notices" aria-label="I notice">${cards}${rest}</section>`;
}

/** The design's NOTICE_CSS, added to WIZARD_STYLE (webviewHtml.ts) one rule a line. */
export const NOTICE_CSS: readonly string[] = [
  '.wz-notices { display: flex; flex-direction: column; gap: 12px; }',
  '.wz-nc { gap: 10px; }',
  '.wz-nc .wz-title { margin: 0; text-transform: none; letter-spacing: normal; font-size: 15px; font-weight: 300; color: var(--head); }',
  '.wz-nc .wz-title strong { font-weight: 400; color: var(--strong); }',
  '.wz-nc .wz-nq { margin: 0; font-size: 13px; line-height: 1.45; color: var(--needt); }',
  '.wz-nc .wz-nmore { margin-left: auto; }',
  '.wz-nmoreb { display: flex; flex-direction: column; gap: 10px; }',
  '.wz-nmoreb[hidden] { display: none; }',
  '.wz-nc .wz-preview, .wz-nc .wz-find { background: var(--need2); }',
  ".wz-nc .wz-find .dt { font-family: 'IBM Plex Mono', var(--vscode-editor-font-family, ui-monospace), monospace; }",
];

// --- the state and the acts ---------------------------------------------------------------------------------------------------

export interface NoticeCardsPorts {
  /** The roster's repositories, their readers and the memory: the very ports the chat tools use (`ConfigPorts.notice`). */
  notice: NoticePorts;
  store: SettingsStore;
  /** The installed manifest's settings (the Settings page's own defs). */
  defs(): readonly SettingDef[];
  /** The modal that shows the exact write for approval. True: the person approved it. */
  confirm(title: string, lines: string[]): Promise<boolean>;
  /** Runs `jobs.configureInChat` with a request. */
  addByHand(request: string): Promise<void>;
  trace?(line: string): void;
}

const CONFIRM_TITLE = 'J.O.B.S setup: save a setting';

/** The value the Settings page's editor takes for a setting (setupTools.ts does the same for the chat path). */
function rawOf(value: unknown, def: SettingDef): unknown {
  if (def.editor === 'lines') return Array.isArray(value) ? value.map(String).join('\n') : value;
  if (def.editor === 'json') return typeof value === 'string' ? value : JSON.stringify(value);
  return value;
}

export class NoticeCards {
  private found: { cards: NoticeCardData[]; notRecognised: NotRecognisedData[] } = { cards: [], notRecognised: [] };
  private expanded = new Set<string>();
  private notes: Record<string, string> = {};

  constructor(private readonly p: NoticeCardsPorts) {}

  private memory(): NoticeMemory {
    return new NoticeMemory(this.p.notice.memory, this.p.notice.now);
  }

  /** What the screen draws: the scan's cards that the memory still shows (a Not now or Never card is gone), every not-recognised line. */
  state(): NoticesState {
    const mem = this.memory();
    const cards: NoticeCardData[] = [];
    for (const repo of new Set(this.found.cards.map((c) => c.repo))) {
      const mine = this.found.cards.filter((c) => c.repo === repo);
      const shown = new Set(mem.pending(repo, mine.map((c) => c.notice)).map((n) => n.id));
      cards.push(...mine.filter((c) => shown.has(c.notice.id)));
    }
    return { cards, notRecognised: this.found.notRecognised, expanded: [...this.expanded], ...(Object.keys(this.notes).length > 0 ? { notes: this.notes } : {}) };
  }

  /** The scan of every roster repository, the same walk `jobs_noticeScan` makes. Never throws: a repository that cannot be read says nothing. */
  async rescan(): Promise<void> {
    const cards: NoticeCardData[] = [];
    const notRecognised: NotRecognisedData[] = [];
    let repos: { name: string; path: string | undefined }[] = [];
    try {
      repos = this.p.notice.repos();
    } catch {
      repos = [];
    }
    for (const r of repos) {
      if (!r.path) continue;
      try {
        const files = this.p.notice.files ? this.p.notice.files(r.path) : repoFilesOf(r.path);
        const scan = await scanRepo(files, this.p.notice.readers(r.path), { repoKey: r.name, checksRepos: this.p.store.read('jobs.checks.repos').value });
        cards.push(...scan.notices.map((notice) => ({ repo: r.name, notice })));
        notRecognised.push(...scan.notRecognised.map((line) => ({ repo: r.name, line })));
      } catch {
        // an unreadable repository says nothing
      }
    }
    this.found = { cards, notRecognised };
    const live = new Set(cards.map((c) => noticeArg(c.repo, c.notice.id)));
    this.expanded = new Set([...this.expanded].filter((a) => live.has(a)));
    this.notes = Object.fromEntries(Object.entries(this.notes).filter(([a]) => live.has(a)));
  }

  /** True when the control is one of this section's (the controller hands those over before its own table). */
  static owns(control: string): boolean {
    return CONTROL_IDS.includes(control);
  }

  /** One press. The page is redrawn by the caller afterwards. */
  async handle(control: string, arg: string | undefined): Promise<void> {
    const at = splitArg(arg);
    if (!at || !arg) return;
    if (control === 'noticeAddByHand') {
      const row = this.found.notRecognised.find((d) => d.repo === at.repo && `${d.line.kind}:${d.line.name}` === at.id);
      if (!row) return;
      await this.p.addByHand(`In ${at.repo}: ${notRecognisedDetail(row.line)}. Nothing in the catalogue recognised it. Help me add its test command by hand: find the right command, then save it in jobs.checks.repos for ${at.repo} through the approval card.`);
      return;
    }
    const d = this.state().cards.find((c) => c.repo === at.repo && c.notice.id === at.id);
    if (!d) return; // the card is gone (answered, or the scan moved on): a stale click does nothing
    delete this.notes[arg];
    if (control === 'noticeMore') {
      if (this.expanded.has(arg)) this.expanded.delete(arg);
      else this.expanded.add(arg);
      return;
    }
    if (control === 'noticeNotNow' || control === 'noticeNever') {
      this.memory().answer(d.repo, d.notice.id, control === 'noticeNever' ? 'never' : 'notNow', d.notice.fingerprint);
      this.p.trace?.(`[jobs-notice] ${d.repo} ${d.notice.id}: ${control === 'noticeNever' ? 'never' : 'notNow'} (setup screen)`);
      return;
    }
    if (control === 'noticeConfigure') await this.configure(d, arg);
  }

  /** This card rebuilt from the repository and the store as they are now, or undefined when it is gone or its evidence (fingerprint) is not the one shown. */
  private async freshCard(shown: NoticeCardData): Promise<NoticeCardData | undefined> {
    try {
      const repo = this.p.notice.repos().find((r) => r.name === shown.repo);
      if (!repo?.path) return undefined;
      const files = this.p.notice.files ? this.p.notice.files(repo.path) : repoFilesOf(repo.path);
      const scan = await scanRepo(files, this.p.notice.readers(repo.path), { repoKey: repo.name, checksRepos: this.p.store.read('jobs.checks.repos').value });
      const notice = scan.notices.find((x) => x.id === shown.notice.id);
      return notice && notice.fingerprint === shown.notice.fingerprint ? { repo: shown.repo, notice } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Configure now: the verdict, the modal with the exact write, the write, the read-back, and only then `configured`. Every refusal leaves a note and writes nothing. */
  private async configure(shown: NoticeCardData, arg: string): Promise<void> {
    // The card was built when the page last scanned; `jobs.checks.repos` may have changed since (Settings, a chat apply). Rebuild this repository's card from the
    // store as it is NOW and write ITS value, so another repository's entry is never put back from an older object. A card that is gone or whose evidence
    // changed writes nothing.
    const d = await this.freshCard(shown);
    if (!d) {
      this.notes[arg] = 'The repository changed since the card was drawn; look again (Detect again). Nothing was written.';
      await this.rescan();
      return;
    }
    const { key, value } = d.notice.proposed;
    const defs = this.p.defs();
    const verdict = writeVerdict(key, value, defs.some((x) => x.key === key));
    if (!verdict.ok) {
      this.notes[arg] = `Refused: ${verdict.reason} Nothing was written.`;
      return;
    }
    const def = defs.find((x) => x.key === key);
    const unknown = unregisteredText(this.p.store, key);
    if (!def || unknown) {
      this.notes[arg] = `Not saved: ${unknown ?? `${key} is not a setting of the installed J.O.B.S.`} Nothing was written.`;
      return;
    }
    const lines = [`J.O.B.S will save this to your settings (${key}):`, ...previewRows(d.notice, d.repo).map((r) => `${r.label}: ${r.value}`)];
    let approved = false;
    try {
      approved = await this.p.confirm(CONFIRM_TITLE, lines);
    } catch {
      approved = false;
    }
    if (!approved) {
      this.notes[arg] = 'Nothing was written.';
      return;
    }
    const out = await applyEdit(defs, this.p.store, { op: 'set', key, raw: rawOf(value, def) });
    if (!out.ok) {
      this.notes[arg] = `Not saved: ${out.error}`;
      return;
    }
    if (!holdsProposed(this.p.store.read(key).value, value)) {
      this.notes[arg] = `Saved, but ${key} does not read back as proposed, so the card stays. Check it in Settings.`;
      return;
    }
    this.memory().answer(d.repo, d.notice.id, 'configured' satisfies NoticeAnswer, d.notice.fingerprint);
    this.p.trace?.(`[jobs-notice] ${d.repo} ${d.notice.id}: configured (setup screen)`);
    await this.rescan();
  }
}

const CONTROL_IDS: readonly string[] = ['noticeConfigure', 'noticeNotNow', 'noticeNever', 'noticeMore', 'noticeAddByHand'];
