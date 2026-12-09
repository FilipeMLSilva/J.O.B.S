// "Expose Mechanism", the `vscode`-free core. The exposed folder (`~/.copilot/jobs`),
// what it holds and every rule about it live in the Rust sidecar (`expose/*`);
// this file only asks the sidecar, shows the answer and keeps the user in
// control: nothing is written until the person presses Expose Mechanism and answers
// the warning with its one confirming button, and a backup failure is told, never hidden.
// There is no in-app way back: the way back is an uninstall and reinstall. The
// uninstall hook (extension/hooks/uninstall.js) leaves a marker; the first activation
// after the reinstall backs the folder up, turns the setting off and tells the person.

import * as nodePath from 'node:path';

export interface ExposeSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface ExposeWarning {
  file: string;
  problem: string;
}

export interface ExposeLoad {
  status: 'disabled' | 'not-exposed' | 'loaded';
  root: string;
  version: string | null;
  overrides: { file: string; sha256: string }[];
  warnings: ExposeWarning[];
  repos: number;
}

interface SourceReport {
  files?: number;
  error?: string;
}

interface BackupInfo {
  dir: string;
  my_edits: string;
  edited: string[];
}

export interface RouteSeed {
  repos: unknown[];
  defaultRepo?: string;
}

export interface ExposeHost {
  homeDir(): string;
  extensionVersion(): string;
  /** `jobs.expose.enabled` */
  enabled(): boolean;
  /** `jobs.expose.path`: empty or `~/.copilot/jobs` mean the default folder. */
  configuredPath(): string;
  /** Mirror the exposed state into `jobs.expose.enabled`. May throw (see `classifyConfigWriteError`). */
  setEnabled(value: boolean): Promise<void>;
  /** Is the exposed marker (`<exposed folder>/.exposed`) there? The marker is the truth, the setting a mirror. */
  exposedMarker(root: string): boolean;
  setExposedMarker(root: string, on: boolean): void;
  /** The packaged J.O.B.S source (`<extension>/source`), when this VSIX carries it. */
  sourceDir(): string | undefined;
  reloadWindow(): Promise<void>;
  openUserSettings(): Promise<void>;
  /** The `jobs.routing.repos` setting, to seed `repos.json` with. */
  routeSeed(): RouteSeed | undefined;
  info(message: string, ...buttons: string[]): Promise<string | undefined>;
  warn(message: string, ...buttons: string[]): Promise<string | undefined>;
  /** A modal dialog (never a toast): `buttons` in order, the first being the safe one.
   * Returns the label of the button the person pressed, or undefined when it was dismissed. */
  modal(message: string, detail: string, buttons: string[]): Promise<string | undefined>;
  /** Is the uninstall marker (left by the `vscode:uninstall` hook) in the exposed folder? */
  hasUninstallMarker(root: string): boolean;
  clearUninstallMarker(root: string): void;
  reveal(path: string): Promise<void>;
  openFile(path: string): Promise<void>;
  openMarkdown(text: string): Promise<void>;
  log(message: string): void;
  /** Is the exposed source what runs (live mode)? Told to the sidecar so traces and reports carry the diff hash. */
  liveActive?(): boolean;
  /** The user's agents mapped in the Agents view. Expose adopts these into J.O.B.S; the rest are moved to the backup. */
  integratedAgents?(): string[];
  /** Take the Adaptive blanket off before Hardline moves files, and put it back if Hardline could not finish. */
  liftBlanket?(): Promise<void>;
  reapplyBlanket?(): Promise<void>;
}

/** The Hardline plan the sidecar answers (`hardline/plan`, jobs-expose/src/hardline.rs). */
export interface HardlineEntry {
  rel: string;
  kind: string;
  what: string;
  mixed?: boolean;
}
export interface HardlinePlan {
  moves: HardlineEntry[];
  adopt: HardlineEntry[];
  unknown: HardlineEntry[];
  stay_state: HardlineEntry[];
  stay_jobs: HardlineEntry[];
}

export const RESTORE_LABEL = 'Restore my previous .copilot setup';
export const RESTORE_NOT_NOW = 'Not now';
const LIST_CAP = 30;

function listLines(entries: HardlineEntry[], note: (e: HardlineEntry) => string = (e) => e.rel): string[] {
  const shown = entries.slice(0, LIST_CAP).map((e) => `    - ${note(e)}`);
  if (entries.length > LIST_CAP) shown.push(`    - and ${entries.length - LIST_CAP} more`);
  return shown;
}

/**
 * What the warning adds for the Hardline Mechanism: exactly what moves, what is adopted, what stays, and the items J.O.B.S
 * does not know separately. Everything listed here is what `hardline/apply` then does; nothing is deleted.
 */
export function hardlineDetail(plan: HardlinePlan, home: string): string {
  const out: string[] = ['', 'EXPOSE TURNS THE ADAPTIVE MECHANISM INTO THE HARDLINE MECHANISM: J.O.B.S becomes the mechanism, and your Copilot configuration is moved out of its way. Nothing is deleted.', ''];
  out.push(`• MOVES to ${home}/.copilot-backups/<UTC>-pre-expose/ (with a manifest): ${plan.moves.length} item${plan.moves.length === 1 ? '' : 's'}`);
  out.push(...(plan.moves.length ? listLines(plan.moves, (e) => `${e.rel} (${e.what}${e.mixed ? ', your text only: the J.O.B.S block stays' : ''})`) : ['    - nothing']));
  out.push(`• ADOPTED into J.O.B.S (copied into its agent folder in the exposed tree, the original goes to the backup, and they appear as new files in "Diff my source edits"): ${plan.adopt.length}`);
  out.push(...(plan.adopt.length ? listLines(plan.adopt) : ['    - none (integrate agents in J.O.B.S: Agents first if you want to keep some)']));
  out.push(`• NOT KNOWN to J.O.B.S (neither state nor mechanism it recognises; also moved, so you can see them): ${plan.unknown.length}`);
  out.push(...(plan.unknown.length ? listLines(plan.unknown) : ['    - none']));
  out.push(`• STAYS: your sign-in, sessions, history, memory, logs and caches (${plan.stay_state.length} item${plan.stay_state.length === 1 ? '' : 's'}), and everything J.O.B.S owns (${plan.stay_jobs.length}).`);
  out.push(...listLines(plan.stay_state, (e) => e.rel));
  out.push('', 'Reinstalling J.O.B.S offers "Restore my previous .copilot setup", which puts all of this back from the manifest and lists any conflict.');
  out.push("Honest limit: only your user-level ~/.copilot can be cleaned. Built-in Copilot and VS Code features, your VS Code profile's prompts folder and organisation policy are outside J.O.B.S's reach.");
  return out.join('\n');
}

export const OPEN_FOLDER = 'Open exposed folder';
export const OPEN_BACKUP = 'Open backup';
export const SHOW_EDITS = 'Show my edits';
export const DEFAULT_PATH = '~/.copilot/jobs';
/** The one-line marker shown in the sidebar and on the settings page while exposed. */
export const EXPOSED_MARKER = 'Exposed mechanism: test environment';
/** The only button of the warning that proceeds. */
export const EXPOSE_CONFIRM_LABEL = 'I understand — expose the mechanism';
export const EXPOSE_CANCEL_LABEL = 'Cancel';
export const EXPOSE_DETAILS_LABEL = 'Read the full details';
export const EXPOSE_TITLE = 'Expose Mechanism: this cannot be undone from inside J.O.B.S.';
/** The file Expose Mechanism writes into the exposed folder: its presence IS the exposed state. */
export const EXPOSED_MARKER_FILE = '.exposed';
export const RELOAD_WINDOW = 'Reload Window';
export const OPEN_SETTINGS = 'Open User Settings (JSON)';
/** What every surface says once J.O.B.S was rebuilt from edited source: the compiled safety rules then hold only as far as the edit keeps them. */
export const LOCAL_BUILD_MARKER = 'locally built from edited source';

/** `1.1.1-local.3` -> `1.1.1`. The shipped version is what the exposed folder's manifest tracks, so a local build never counts as an update. */
export function baseVersion(version: string): string {
  return version.replace(/-local\.\d+$/, '');
}

export function isLocalBuildVersion(version: string): boolean {
  return /-local\.\d+$/.test(version);
}

/** The honest one-liner for a locally built J.O.B.S, with the patch's SHA-256 when known. */
export function localBuildMarker(patchSha256?: string): string {
  return patchSha256 ? `${LOCAL_BUILD_MARKER} (patch sha256 ${patchSha256.slice(0, 12)})` : LOCAL_BUILD_MARKER;
}

/** The file the uninstall hook writes into the exposed folder. */
export const UNINSTALL_MARKER = '.uninstalled';

/** The warning, in plain words. Every line is a promise the rest of this file keeps. */
export function exposeWarning(where: string): string {
  return [
    'WARNING. Please read this before you go on.',
    '',
    '• This is a test environment for people who want to experiment and tune J.O.B.S.',
    '• J.O.B.S will run from the exposed files from now on, at your own risk.',
    '• IT CANNOT BE UNDONE FROM INSIDE J.O.B.S. The only way back is to uninstall and reinstall J.O.B.S.',
    '• It may break setup work you have in progress.',
    '• Updates back up your edits, then replace the shipped files.',
    '• The J.O.B.S source (Rust and TypeScript) is exposed too, and it runs LIVE: while live mode is on (the default, `jobs.expose.live`), J.O.B.S builds and runs what you edit in the source folder. A Rust edit rebuilds and restarts the sidecar; a TypeScript edit is bundled and loaded after one Reload Window. It executes the code you edit, so keep that folder private to your account.',
    '• The compiled-in guarantees no longer hold once the source is editable. The safety rules (mode lock, merge only on your click, secret scan, approvals, kill switch, budget) are compiled code and hold only as far as your edit leaves them. Every trace, incident report and submission.md says "LIVE: running from exposed source" with the hash of your edits. A VSIX you build from the edited source with Rebuild is marked "locally built from edited source".',
    '• Live mode needs cargo, node and npm; without them it stays off and says which is missing, and the shipped J.O.B.S keeps running. A build that fails never replaces the last good one.',
    '',
    `The agent definitions, prompts, repo mapping and model settings are written to ${where} (the agents themselves ship with the extension: nothing is written to ~/.copilot/agents), and the source to ${where}/source with an untouched copy in ${where}/.shipped/source. Anything already there is backed up first.`,
  ].join('\n');
}

/** What the dialog itself says: short enough that its buttons stay on screen. The whole text is one click away (Read the full details). */
export function exposeSummary(where: string, plan: HardlinePlan | undefined): string {
  return [
    'A test environment for tuning J.O.B.S, at your own risk:',
    '• It cannot be undone from inside J.O.B.S: only uninstalling and reinstalling goes back.',
    `• J.O.B.S then runs LIVE from the files and source written to ${where}: what you edit there is built and run.`,
    '• The compiled safety rules hold only as far as your edits leave them.',
    plan ? `• ${plan.moves.length + plan.adopt.length + plan.unknown.length} item(s) of your ~/.copilot move to a backup (${plan.adopt.length} adopted into J.O.B.S; nothing is deleted).` : '• Nothing of your ~/.copilot is moved (J.O.B.S could not list it).',
    '',
    'Read the full details before you go on.',
  ].join('\n');
}

/** `~` and `~/x` expand to the home folder. Anything else must already be absolute. */
export function resolveRoot(configured: string, home: string): string | undefined {
  const raw = configured.trim() || DEFAULT_PATH;
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return nodePath.join(home, raw.slice(2));
  return nodePath.isAbsolute(raw) ? raw : undefined;
}

function params(host: ExposeHost, extra: Record<string, unknown> = {}): Record<string, unknown> | undefined {
  const home = host.homeDir();
  const root = resolveRoot(host.configuredPath(), home);
  if (!root) return undefined;
  return { home, root, ...extra };
}

export type ConfigWriteFailure = 'unregistered' | 'invalid-settings' | 'unsaved-settings' | 'modified' | 'policy' | 'no-workspace' | 'file-system' | 'unknown';

/**
 * Why a `getConfiguration().update()` threw. VS Code's configuration editing refuses with these
 * (matched on the error's `code`/`name` and on its message, which differ by VS Code version):
 * the key is not registered (an extension update without a window reload, or a stale host),
 * the settings file has errors, the file has unsaved changes or changed underneath, the
 * setting is locked by a system policy, there is no workspace for a workspace write, or the
 * file system refused (read-only, permission, disk full, locked).
 */
export function classifyConfigWriteError(err: unknown): { kind: ConfigWriteFailure; cause: string } {
  const e = err as { code?: unknown; name?: unknown; message?: unknown } | undefined;
  const message = typeof e?.message === 'string' ? e.message : String(err);
  const tag = `${typeof e?.code === 'string' ? e.code : ''} ${typeof e?.name === 'string' ? e.name : ''} ${message}`;
  const rules: [RegExp, ConfigWriteFailure][] = [
    [/not a registered configuration|ERROR_UNKNOWN_KEY|unknown configuration/i, 'unregistered'],
    [/ERROR_POLICY|system policy|managed by your organization/i, 'policy'],
    [/ERROR_NO_WORKSPACE|no workspace is opened/i, 'no-workspace'],
    [/ERROR_CONFIGURATION_FILE_DIRTY|unsaved changes/i, 'unsaved-settings'],
    [/FILE_MODIFIED_SINCE|contents of the file are newer/i, 'modified'],
    [/ERROR_INVALID_CONFIGURATION|ERROR_INVALID_FILE|correct errors\/warnings|errors in it/i, 'invalid-settings'],
    [/EACCES|EPERM|EROFS|ENOSPC|EBUSY|ENOENT|NoPermissions|FileSystemError|read-only|readonly/i, 'file-system'],
  ];
  return { kind: rules.find(([re]) => re.test(tag))?.[1] ?? 'unknown', cause: message };
}

/** The one message shown when mirroring the setting fails: names the cause and what to do. */
export function configWriteMessage(failure: { kind: ConfigWriteFailure; cause: string }): string {
  const why: Record<ConfigWriteFailure, string> = {
    unregistered:
      'VS Code does not know the setting `jobs.expose.enabled` yet. This usually means J.O.B.S was updated and the window was not reloaded afterwards. Reload the window and the setting will be in sync.',
    'invalid-settings': 'Your user settings.json has errors, so VS Code refused to write to it. Fix the errors in that file; the setting then syncs on the next start.',
    'unsaved-settings': 'Your user settings.json has unsaved changes open in an editor. Save or close it; the setting then syncs on the next start.',
    modified: 'Your user settings.json changed while VS Code was writing to it. Reload the window and it will sync.',
    policy: 'The setting `jobs.expose.enabled` is locked by a system policy, so it cannot be written here.',
    'no-workspace': 'VS Code tried a workspace write but no workspace is open. Open a folder, or reload the window.',
    'file-system': 'VS Code could not write your user settings.json (it may be read-only, locked by another program, or the disk is full).',
    unknown: 'VS Code refused to write the setting `jobs.expose.enabled`.',
  };
  return `J.O.B.S: ${why[failure.kind]} (${failure.cause}) The mechanism itself is exposed and works: the exposed folder's own marker is what J.O.B.S trusts, the setting only mirrors it.`;
}

const BAD_PATH = 'J.O.B.S: `jobs.expose.path` must be an absolute folder or start with `~/`. Nothing was changed.';

function summarizeWarnings(w: ExposeWarning[]): string {
  const shown = w.slice(0, 3).map((x) => `${x.file}: ${x.problem}`);
  const more = w.length > 3 ? ` (and ${w.length - 3} more)` : '';
  return `J.O.B.S: ${w.length} exposed file${w.length === 1 ? ' is' : 's are'} not valid and ${w.length === 1 ? 'was' : 'were'} not used, so the built-in is running for ${w.length === 1 ? 'it' : 'them'}. ${shown.join(' | ')}${more}`;
}

export class ExposeEngine {
  private lastWarned = '';
  /** Set once an after-reinstall un-expose ran, so a setting that could not be turned off cannot switch it back on. */
  private forcedOff = false;
  constructor(
    private readonly host: ExposeHost,
    private readonly sidecar: ExposeSidecar,
  ) {}

  /** Exposed or not: the folder's marker wins; the setting still counts for a folder exposed by an older J.O.B.S that wrote no marker. */
  private effective(): boolean {
    if (this.forcedOff) return false;
    const root = resolveRoot(this.host.configuredPath(), this.host.homeDir());
    return (root !== undefined && this.host.exposedMarker(root)) || this.host.enabled();
  }

  /**
   * Mirror the exposed state into the setting. A failed write never undoes or blocks the
   * exposure: with `tell` the person gets one message naming the cause (and Reload Window).
   */
  private async mirror(value: boolean, tell: boolean): Promise<boolean> {
    try {
      await this.host.setEnabled(value);
      return true;
    } catch (err) {
      const failure = classifyConfigWriteError(err);
      this.host.log(`[jobs-expose] could not write jobs.expose.enabled (${failure.kind}): ${failure.cause}`);
      if (tell) {
        const buttons = failure.kind === 'invalid-settings' || failure.kind === 'unsaved-settings' ? [RELOAD_WINDOW, OPEN_SETTINGS] : [RELOAD_WINDOW];
        void this.host.warn(configWriteMessage(failure), ...buttons).then((c) => {
          if (c === RELOAD_WINDOW) void this.host.reloadWindow();
          else if (c === OPEN_SETTINGS) void this.host.openUserSettings();
        });
      }
      return false;
    }
  }

  /** The source copy is told, never hidden, when it could not be written; the rest of the exposure stands. */
  private tellSource(src: SourceReport | null | undefined): void {
    if (!src?.error) return;
    void this.host.warn(`J.O.B.S could not write its source into the exposed folder (${src.error}). The prompts, agents and settings are exposed; the source copy is not, and the next start tries again.`, OPEN_FOLDER).then((c) => {
      if (c === OPEN_FOLDER) void this.host.reveal(String(resolveRoot(this.host.configuredPath(), this.host.homeDir())));
    });
  }

  /** Read the folder into the sidecar. */
  async load(): Promise<ExposeLoad | undefined> {
    const p = params(this.host, { enabled: this.effective(), live: this.host.liveActive?.() ?? false });
    if (!p) {
      void this.host.warn(BAD_PATH);
      return undefined;
    }
    const report = await this.sidecar.request<ExposeLoad>('expose/load', p);
    const key = JSON.stringify(report.warnings);
    if (report.warnings.length > 0 && key !== this.lastWarned) {
      this.lastWarned = key;
      // Never silent: the warning names the file and the problem.
      void this.host.warn(summarizeWarnings(report.warnings), OPEN_FOLDER).then((c) => {
        if (c === OPEN_FOLDER) void this.host.reveal(report.root);
      });
    } else if (report.warnings.length === 0) {
      this.lastWarned = '';
    }
    if (report.overrides.length > 0) {
      this.host.log(`[jobs-expose] running from ${report.overrides.length} edited file(s): ${report.overrides.map((o) => `${o.file}@${o.sha256.slice(0, 12)}`).join(', ')}`);
    }
    return report;
  }

  /** On activation (and after a sidecar restart): the version check, then load. */
  async onActivate(): Promise<ExposeLoad | undefined> {
    await this.afterReinstall();
    if (this.effective()) {
      const p = params(this.host, { version: baseVersion(this.host.extensionVersion()), routeConfig: this.host.routeSeed(), sourceDir: this.host.sourceDir() });
      if (p) {
        await this.upgrade(p);
        // The marker is the truth: a mirror that failed earlier is retried quietly (it works after a reload).
        if (!this.host.enabled() && this.host.exposedMarker(String(p.root))) await this.mirror(true, false);
      }
    }
    return this.load();
  }

  private async upgrade(p: Record<string, unknown>): Promise<void> {
    type Up = { status: string; error?: string; source?: SourceReport | null; report?: { backup?: BackupInfo | null; version: string } };
    let up: Up;
    try {
      up = await this.sidecar.request<Up>('expose/upgrade', p);
    } catch (err) {
      this.host.log(`[jobs-expose] upgrade check failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (up.status === 'backup-failed') {
      void this.host.warn(
        `J.O.B.S ${this.host.extensionVersion()} has new defaults for the exposed folder, but the backup of your files could not be made (${up.error ?? 'unknown error'}), so NOTHING was overwritten and your files stay as they are.`,
        OPEN_FOLDER,
      ).then((c) => {
        if (c === OPEN_FOLDER) void this.host.reveal(String(p.root));
      });
      return;
    }
    this.tellSource(up.source);
    if (up.status !== 'upgraded') return;
    const backup = up.report?.backup;
    const edited = backup?.edited.length ?? 0;
    const buttons = backup ? [OPEN_BACKUP, SHOW_EDITS] : [];
    void this.host
      .info(
        `J.O.B.S was updated, so the exposed folder now has the new defaults. Your previous files were backed up first${edited > 0 ? ` and ${edited} edited file(s) are listed in MY-EDITS.md` : ' (you had not edited any)'}.`,
        ...buttons,
      )
      .then((c) => {
        if (!backup) return;
        if (c === OPEN_BACKUP) void this.host.reveal(backup.dir);
        else if (c === SHOW_EDITS) void this.host.openFile(backup.my_edits);
      });
  }

  /** The Expose Mechanism button. */
  async expose(): Promise<boolean> {
    const p = params(this.host, { version: baseVersion(this.host.extensionVersion()), routeConfig: this.host.routeSeed(), sourceDir: this.host.sourceDir() });
    if (!p) {
      void this.host.warn(BAD_PATH);
      return false;
    }
    const where = String(p.root);
    const integrated = this.host.integratedAgents?.() ?? [];
    let plan: HardlinePlan | undefined;
    try {
      plan = (await this.sidecar.request<{ plan: HardlinePlan }>('hardline/plan', { home: this.host.homeDir(), integrated })).plan;
    } catch (err) {
      this.host.log(`[jobs-expose] hardline plan failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const detail = exposeWarning(where) + (plan ? hardlineDetail(plan, this.host.homeDir()) : '\n\nJ.O.B.S could not list what would move from your ~/.copilot, so it will not move anything.');
    // The dialog says the few things that matter; the
    // full warning and the list of what moves open in an editor tab (it scrolls), and the same short question comes back.
    // Cancel is listed first, so it is the safe default; only the exact confirming button proceeds.
    for (;;) {
      const chosen = await this.host.modal(EXPOSE_TITLE, exposeSummary(where, plan), [EXPOSE_CANCEL_LABEL, EXPOSE_DETAILS_LABEL, EXPOSE_CONFIRM_LABEL]);
      if (chosen === EXPOSE_DETAILS_LABEL) {
        await this.host.openMarkdown(`# ${EXPOSE_TITLE}\n\n${detail}`);
        continue;
      }
      if (chosen !== EXPOSE_CONFIRM_LABEL) return false;
      break;
    }
    type Out = { ok: boolean; error?: string; source?: SourceReport | null; report?: { root: string; written: string[]; backup?: BackupInfo | null }; load?: ExposeLoad };
    let out: Out;
    try {
      out = await this.sidecar.request<Out>('expose/export', p);
    } catch (err) {
      void this.host.warn(`J.O.B.S could not expose the mechanism: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    if (!out.ok) {
      void this.host.warn(`J.O.B.S did not expose the mechanism and changed nothing it could not back up: ${out.error ?? 'unknown error'}`, OPEN_FOLDER).then((c) => {
        if (c === OPEN_FOLDER) void this.host.reveal(where);
      });
      return false;
    }
    // The Adaptive blanket comes off, then the Hardline move (the source copy exists now, so the adopted agents land
    // in it as new files). A move that fails is undone by the sidecar and told; the exposure itself stands.
    const hardline = plan ? await this.hardline(p, integrated) : undefined;
    // The marker first (it is the truth), then the mirror; a failed mirror is told but never undoes the exposure.
    this.host.setExposedMarker(where, true);
    this.forcedOff = false;
    await this.mirror(true, true);
    this.tellSource(out.source);
    const backup = out.report?.backup;
    const buttons = [OPEN_FOLDER, ...(backup ? [OPEN_BACKUP] : [])];
    const movedCount = hardline ? hardline.moved.length + hardline.unknown_moved.length : 0;
    const moved = hardline ? ` Your Copilot setup was moved to ${hardline.backup_dir} (${movedCount} item${movedCount === 1 ? '' : 's'}, ${hardline.adopted.length} adopted into J.O.B.S).` : '';
    void this.host
      .info(
        `The Hardline Mechanism is on: the mechanism is exposed at ${where}. Read README.md there for what you can edit.${moved} ${backup ? 'The previous files were backed up first. ' : ''}Prompt, agent, repo and model edits apply on the next run; the source runs live (a status item shows it). This is a test environment: the way back is to uninstall and reinstall J.O.B.S.`,
        ...buttons,
      )
      .then((c) => {
        if (c === OPEN_FOLDER) void this.host.reveal(where);
        else if (c === OPEN_BACKUP && backup) void this.host.reveal(backup.dir);
      });
    if (out.load && out.load.warnings.length > 0) void this.load();
    return true;
  }

  /** Lift the blanket, move the user's mechanism (Hardline), put the blanket back if it failed. */
  private async hardline(p: Record<string, unknown>, integrated: string[]): Promise<{ backup_dir: string; moved: string[]; unknown_moved: string[]; adopted: unknown[] } | undefined> {
    try {
      await this.host.liftBlanket?.();
      const r = await this.sidecar.request<{ ok: boolean; applied: { backup_dir: string; moved: string[]; unknown_moved: string[]; adopted: unknown[] } }>('hardline/apply', { ...p, integrated, approved: true });
      return r.applied;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.host.log(`[jobs-expose] hardline failed: ${why}`);
      void this.host.warn(`J.O.B.S exposed the mechanism, but your ~/.copilot setup was NOT moved (${why}). Nothing was changed there; the blanket is put back.`);
      await this.host.reapplyBlanket?.().catch(() => undefined);
      return undefined;
    }
  }

  /** After a reinstall (or by the command): offer to put the moved-aside `.copilot` setup back. */
  async offerRestore(opts: { quiet?: boolean } = {}): Promise<boolean> {
    let can: { available: boolean; moved?: number; adopted?: number; dir?: string };
    try {
      can = await this.sidecar.request('hardline/restorable', { home: this.host.homeDir() });
    } catch {
      return false;
    }
    if (!can.available) {
      if (!opts.quiet) void this.host.info('There is no moved-aside .copilot setup to restore.');
      return false;
    }
    const detail = `Expose moved ${can.moved ?? 0} item(s) out of your ~/.copilot into ${can.dir ?? 'the backup'}. Restoring puts each back exactly where it was (from the manifest). Anything that cannot go back, because something else is there now, is listed and left alone.`;
    const chosen = await this.host.modal('Restore your previous .copilot setup?', detail, [RESTORE_NOT_NOW, RESTORE_LABEL]);
    if (chosen !== RESTORE_LABEL) return false;
    try {
      const r = await this.sidecar.request<{ ok: boolean; restored: string[]; conflicts: { rel: string; why: string }[] }>('hardline/restore', { home: this.host.homeDir(), approved: true });
      void this.host.info(
        r.conflicts.length
          ? `Restored ${r.restored.length} item(s). ${r.conflicts.length} could not go back: ${r.conflicts.map((c) => `${c.rel} (${c.why})`).join('; ')}.`
          : `Restored ${r.restored.length} item(s): your previous .copilot setup is back exactly as it was.`,
      );
      return true;
    } catch (err) {
      void this.host.warn(`J.O.B.S could not restore your .copilot setup: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * The way back. J.O.B.S has no button for it: the `vscode:uninstall` hook leaves a marker
   * in the exposed folder, and the first activation after the reinstall finds it, backs the
   * folder up (with MY-EDITS.md), turns `jobs.expose.enabled` off and says so plainly.
   * The folder is cleared only after the backup is whole (no merge: a reinstall starts clean). If the backup fails nothing is changed and the marker stays,
   * so the next activation tries again.
   */
  async afterReinstall(): Promise<boolean> {
    const p = params(this.host);
    if (!p) return false;
    const root = String(p.root);
    if (!this.host.hasUninstallMarker(root)) return false;
    type Out = { ok: boolean; error?: string; backup?: BackupInfo | null };
    let out: Out;
    try {
      out = await this.sidecar.request<Out>('expose/unexpose', p);
    } catch (err) {
      this.host.log(`[jobs-expose] after-reinstall backup failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    if (!out.ok) {
      void this.host.warn(
        `J.O.B.S was reinstalled, but the backup of your exposed folder could not be made (${out.error ?? 'unknown error'}), so nothing was changed and the exposed mechanism is still on. It will try again next time J.O.B.S starts.`,
        OPEN_FOLDER,
      ).then((c) => {
        if (c === OPEN_FOLDER) void this.host.reveal(root);
      });
      return false;
    }
    this.host.setExposedMarker(root, false);
    this.forcedOff = true;
    // If the setting cannot be turned off now, the uninstall marker stays so the next start tries again.
    if (await this.mirror(false, true)) this.host.clearUninstallMarker(root);
    const backup = out.backup;
    void this.host
      .info(
        `J.O.B.S was reinstalled, so it is back to the contained version (the exposed mechanism is off). ${
          backup ? `Your exposed folder was backed up first, edits listed in MY-EDITS.md, at ${backup.dir}.` : 'There was no exposed folder to back up.'
        } The folder at ${root} was cleared so this version starts clean (nothing is merged); a fix that did not ship is recovered from the backup by hand. Live mode is off with it. Expose Mechanism turns it on again.`,
        ...(backup ? [OPEN_BACKUP, SHOW_EDITS] : []),
      )
      .then((c) => {
        if (!backup) return;
        if (c === OPEN_BACKUP) void this.host.reveal(backup.dir);
        else if (c === SHOW_EDITS) void this.host.openFile(backup.my_edits);
      });
    await this.offerRestore({ quiet: true });
    return true;
  }

  async openFolder(): Promise<void> {
    const p = params(this.host);
    if (!p) {
      void this.host.warn(BAD_PATH);
      return;
    }
    const st = await this.sidecar.request<{ exposed: boolean; root: string }>('expose/status', p);
    if (!st.exposed) {
      void this.host.info('Nothing is exposed yet. Press Expose Mechanism first (in the setup wizard or J.O.B.S: Settings).');
      return;
    }
    await this.host.reveal(st.root);
  }

  /** `J.O.B.S: Export my edits for source`. */
  async exportEdits(): Promise<void> {
    const p = params(this.host);
    if (!p) {
      void this.host.warn(BAD_PATH);
      return;
    }
    const st = await this.sidecar.request<{ exposed: boolean }>('expose/status', p);
    if (!st.exposed) {
      void this.host.info('Nothing is exposed yet, so there are no edits to export.');
      return;
    }
    const out = await this.sidecar.request<{ markdown: string; count: number }>('expose/editsReport', p);
    await this.host.openMarkdown(out.markdown);
    if (out.count === 0) void this.host.info('You have not edited any exposed file yet; the report lists none.');
  }
}

/** The active chat system prompt template: the exposed override when valid, else the built-in. */
export async function fetchChatTemplate(sidecar: ExposeSidecar): Promise<string | undefined> {
  try {
    const r = await sidecar.request<{ template?: string }>('expose/prompt', { id: 'chat-system' });
    return typeof r.template === 'string' && r.template.includes('{{CONTEXT}}') && r.template.includes('{{QUESTION}}') ? r.template : undefined;
  } catch {
    return undefined;
  }
}
