// "Expose Everything", the `vscode`-free core of the two source commands:
//   `J.O.B.S: Diff my source edits`        writes the improvement patch package (diff, base, what/why note, results,
//                                          sanitisation) of `<exposed folder>/source` for the maintainers and the lab;
//   `J.O.B.S: Rebuild from exposed source` checks for cargo and node/npm, builds jobs-core and
//                                          the extension from the exposed source, packages a VSIX
//                                          versioned `<version>-local.<n>` and offers to install it.
// The patch and the rules about the source live in the Rust sidecar (`expose/sourceDiff`,
// `expose/markLocalBuild`); this file runs the build through an injected process port, so a test
// never starts cargo. Nothing runs without one confirmation, every step's output goes to the
// output channel, and a failed step writes a breakage report. The way back is the shipped VSIX.

import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { LOCAL_BUILD_MARKER, baseVersion, resolveRoot, type ExposeSidecar } from './core.js';
import { parseRepoRef } from '../repoRef.js';

export interface BuildStep {
  cmd: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}

/** The process seam. `run` never throws: it resolves with the exit code (127 when the program could not start). */
export interface BuildPorts {
  /** The first line of `<cmd> --version`, or undefined when it cannot be run. */
  probe(cmd: string): Promise<string | undefined>;
  run(step: BuildStep, onLine: (line: string) => void): Promise<number>;
}

export interface SourceHost {
  homeDir(): string;
  configuredPath(): string;
  /** The running J.O.B.S version, e.g. `1.1.1` or `1.1.1-local.2`. */
  extensionVersion(): string;
  platform(): string;
  arch(): string;
  /** `<globalStorage>/incident-reports`, where breakage reports go. */
  reportsDir(): string;
  now(): Date;
  info(message: string, ...buttons: string[]): Promise<string | undefined>;
  warn(message: string, ...buttons: string[]): Promise<string | undefined>;
  modal(message: string, detail: string, buttons: string[]): Promise<string | undefined>;
  openFile(path: string): Promise<void>;
  reveal(path: string): Promise<void>;
  showOutput(): void;
  output(line: string): void;
  /** An input box for the patch's what/why note; undefined when dismissed. Absent: the template is used. */
  prompt?(title: string, hint: string): Promise<string | undefined>;
  /** The person's own hosts and repos (from their settings), redacted literally in the patch package whatever their suffix. */
  knownValues?(): KnownForPatch;
  /** Caveat 8: the summary model writes the What and why from the (redacted) title and patch digest; undefined when it cannot. */
  writeNote?(input: { title: string; changes: string }): Promise<string | undefined>;
  installVsix(path: string): Promise<void>;
  reloadWindow(): Promise<void>;
}

/**
 * Caveat 8: what the note-writing model reads of a patch: each file with its +/- counts and the comment lines the change added (they carry the
 * why), capped. A unified diff in; never the code itself.
 */
export function patchDigest(diff: string, opts: { maxChars?: number; perFile?: number } = {}): string {
  const maxChars = opts.maxChars ?? 18_000;
  const perFile = opts.perFile ?? 14;
  const files: { path: string; add: number; del: number; notes: string[]; created: boolean }[] = [];
  const COMMENT = /^\s*(?:\/\/[/!]?|\/\*\*?|\*(?!\/)|#(?!!)|<!--)\s?(.*\S)/;
  for (const raw of diff.split(/\r?\n/)) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
    if (head) {
      files.push({ path: head[2]!.trim(), add: 0, del: 0, notes: [], created: false });
      continue;
    }
    const f = files[files.length - 1];
    if (!f) continue;
    if (raw.startsWith('new file mode')) f.created = true;
    if (raw.startsWith('+++') || raw.startsWith('---')) continue;
    if (raw.startsWith('-')) f.del++;
    else if (raw.startsWith('+')) {
      f.add++;
      const line = raw.slice(1);
      const prose = (f.path.endsWith('.md') ? line.trim() : COMMENT.exec(line)?.[1]?.trim())?.replace(/\s*(?:\*\/|-->)\s*$/, '');
      if (prose && prose.length > 3 && f.notes.length < perFile && !f.notes.includes(prose)) f.notes.push(prose.slice(0, 220));
    }
  }
  const out: string[] = [];
  let size = 0;
  for (const f of files) {
    const block = [`${f.path} (${f.created ? 'new, ' : ''}+${f.add} -${f.del})`, ...f.notes.map((n) => `  ${n}`)].join('\n');
    if (size + block.length > maxChars) {
      out.push(`... and ${files.length - out.length} more file(s)`);
      break;
    }
    out.push(block);
    size += block.length + 1;
  }
  return out.join('\n');
}

export interface KnownForPatch {
  hosts: string[];
  repos: string[];
}

/**
 * The hosts and repos a patch must never carry, from the settings: every repo reference (`jobs.repo`, `jobs.routing.repos`) as
 * `owner/name` and its host when it names one, and the host of every URL given (`jobs.jira.url`, `jobs.github.host`,
 * `github-enterprise.uri`). `github.com` is public and left out.
 */
export function knownForPatch(input: { repos: readonly (string | undefined)[]; urls: readonly (string | undefined)[] }): KnownForPatch {
  const hosts = new Set<string>();
  const repos = new Set<string>();
  for (const r of input.repos) {
    const ref = r ? parseRepoRef(r) : undefined;
    if (!ref) continue;
    repos.add(`${ref.owner}/${ref.repo}`);
    if (ref.explicitHost) hosts.add(ref.host);
  }
  for (const u of input.urls) {
    const raw = (u ?? '').trim();
    if (!raw) continue;
    try {
      hosts.add(new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase());
    } catch {
      // not a URL: nothing to add
    }
  }
  hosts.delete('github.com');
  hosts.delete('');
  return { hosts: [...hosts], repos: [...repos] };
}

export const REBUILD_CONFIRM = 'Build, package and mark it as a local build';
export const REBUILD_CANCEL = 'Cancel';
export const INSTALL_NOW = 'Install it now';
export const SHOW_VSIX = 'Show the VSIX';
export const OPEN_REPORT = 'Open the report';
export const SHOW_OUTPUT = 'Show the output';
export const RELOAD = 'Reload Window';
export const OPEN_PACKAGE = 'Open the package folder';
export const PATCH_TITLE = 'Improvement patch for the maintainers and the lab';
export const PATCH_PROMPT_TITLE = `${PATCH_TITLE}: a one-line title`;
export const PATCH_PROMPT_HINT = 'A short title, the summary of the change (no ticket text, names or company data). J.O.B.S writes the what and why under it from your edits with the summary model, without company data; the package is redacted again after that.';
export const SOURCE_PATCH_NOTE =
  'The lab takes it in with `git apply` from the J.O.B.S root, adds a sandbox scenario, runs `./jobs verify` and ships the next VSIX; you continue by installing that VSIX (a reinstall starts clean, nothing is merged).';

interface SourceStatus {
  exposed: boolean;
  root: string;
  source?: { present: boolean; editedFiles: number; patchSha256: string | null };
}

interface PackageOut {
  present: boolean;
  count: number;
  error?: string;
  package?: {
    dir: string;
    patchSha256: string;
    diffSha256: string;
    baseVersion: string;
    baseSha256: string;
    redactedLines: number;
    resultFiles: number;
    noteWasTemplate: boolean;
    /** The user's agents Expose adopted: new files in this patch. */
    adoptedAgents?: string[];
  };
}

export interface RebuildResult {
  ok: boolean;
  /** Why nothing was built: `not-exposed`, `no-source`, `missing-tools`, `cancelled`, or the failed step's label. */
  stopped?: string;
  vsix?: string;
  localVersion?: string;
  report?: string;
}

/** The shell on Windows needs `.cmd` shims (`npm`, `npx`) started through it; the process port decides, this names the program. */
const TOOL_HINT: Record<string, string> = {
  cargo: 'cargo (install Rust from https://rustup.rs)',
  node: 'node (install Node.js 18 or newer from https://nodejs.org)',
  npm: 'npm (it comes with Node.js)',
};

export class SourceEngine {
  constructor(
    private readonly host: SourceHost,
    private readonly sidecar: ExposeSidecar,
    private readonly ports: BuildPorts,
  ) {}

  private params(extra: Record<string, unknown> = {}): { home: string; root: string } & Record<string, unknown> {
    const home = this.host.homeDir();
    const root = resolveRoot(this.host.configuredPath(), home);
    if (!root) throw new Error('`jobs.expose.path` must be an absolute folder or start with `~/`.');
    return { home, root, ...extra };
  }

  private async status(): Promise<SourceStatus & { p: ReturnType<SourceEngine['params']> }> {
    const p = this.params();
    return { ...(await this.sidecar.request<SourceStatus>('expose/status', p)), p };
  }

  /**
   */
  async diffEdits(): Promise<boolean> {
    const st = await this.status();
    if (!st.exposed) {
      void this.host.info('Nothing is exposed yet, so there is no source to diff. Press Expose Mechanism first.');
      return false;
    }
    if (!st.source?.present) {
      void this.host.info('This exposed folder has no source copy yet. J.O.B.S writes it on its next start (or press Expose Mechanism again).');
      return false;
    }
    // The person gives the title (dismissing the box means "not now"); caveat 8: the summary model writes the what and why under it.
    const title = this.host.prompt ? await this.host.prompt(PATCH_PROMPT_TITLE, PATCH_PROMPT_HINT) : '';
    if (title === undefined) return false;
    const known = this.host.knownValues?.() ?? { hosts: [], repos: [] };
    const note = await this.aiNote(st.p, title.trim(), known);
    const out = await this.sidecar.request<PackageOut>('expose/patchPackage', { ...st.p, note, known });
    if (out.error) {
      void this.host.warn(`J.O.B.S could not write the improvement patch: ${out.error}`);
      return false;
    }
    const pkg = out.package;
    if (out.count === 0 || !pkg) {
      void this.host.info('You have not edited the exposed source: it is identical to the shipped copy, so there is no patch.');
      return false;
    }
    // A template note is opened for writing; a written one opens the package's README.
    await this.host.openFile(nodePath.join(pkg.dir, pkg.noteWasTemplate ? 'WHAT-AND-WHY.md' : 'README.md'));
    const adopted = pkg.adoptedAgents ?? [];
    const results = pkg.resultFiles > 0 ? `${pkg.resultFiles} local result file(s)` : 'no local results (put the output of `jobs verify` or a sandbox run into results/ in the exposed folder and make the package again)';
    const picked = await this.host.info(
      `${PATCH_TITLE}. ${out.count} source file${out.count === 1 ? '' : 's'} differ${out.count === 1 ? 's' : ''} from the shipped copy (based on J.O.B.S ${pkg.baseVersion}). ` +
        `The package is ${pkg.dir}: the diff (SHA-256 ${pkg.patchSha256}), BASE.json (base source SHA-256 ${pkg.baseSha256.slice(0, 12)}...), ` +
        `${pkg.noteWasTemplate ? 'a what/why note to fill in' : 'your what/why note'}, ${results} ` +
        `and SANITISATION.md (${pkg.redactedLines} added line${pkg.redactedLines === 1 ? '' : 's'} redacted). ` +
        `${adopted.length > 0 ? `${adopted.length} adopted user agent${adopted.length === 1 ? '' : 's'} (${adopted.map((a) => a.split('/').pop()).join(', ')}) travel as new files, sanitised. ` : ''}${SOURCE_PATCH_NOTE}`,
      OPEN_PACKAGE,
    );
    if (picked === OPEN_PACKAGE) await this.host.reveal(pkg.dir);
    return true;
  }

  /**
   * Caveat 8: the What and why, written by the summary model from the person's title and a digest of the patch. What the model reads is redacted
   * first and what it writes is redacted by the package itself (source-code mode, the person's hosts and repos): no company data either way.
   * The title alone (or, with none, the sidecar's template) when the model is not wired or does not answer.
   */
  private async aiNote(p: Record<string, unknown>, title: string, known: KnownForPatch): Promise<string> {
    if (!this.host.writeNote) return title;
    try {
      const diff = await this.sidecar.request<{ path?: string; count?: number }>('expose/sourceDiff', p);
      if (!diff.path || !diff.count) return title;
      const digest = patchDigest(fs.readFileSync(diff.path, 'utf8'));
      const clean = await this.sidecar.request<{ texts?: string[] }>('expose/sanitize', { texts: [title, digest], source: true, known });
      const [t, d] = clean.texts ?? [];
      this.host.output(`[jobs-expose] writing the What and why with the summary model (${digest.length} characters of patch digest)`);
      const text = (await this.host.writeNote({ title: t ?? '', changes: d ?? '' }))?.trim();
      if (!text) return title;
      return title ? `## ${title}\n\n${text}` : text;
    } catch (err) {
      this.host.output(`[jobs-expose] the What and why could not be written by the model, so the title is the note: ${err instanceof Error ? err.message : String(err)}`);
      return title;
    }
  }

  /** `J.O.B.S: Rebuild from exposed source`. */
  async rebuild(): Promise<RebuildResult> {
    const st = await this.status();
    if (!st.exposed) {
      void this.host.info('Nothing is exposed yet, so there is no source to build. Press Expose Mechanism first.');
      return { ok: false, stopped: 'not-exposed' };
    }
    const srcDir = nodePath.join(st.p.root, 'source');
    const extDir = nodePath.join(srcDir, 'extension');
    if (!st.source?.present || !fs.existsSync(nodePath.join(extDir, 'package.json'))) {
      void this.host.info('This exposed folder has no source copy to build yet. J.O.B.S writes it on its next start (or press Expose Mechanism again).');
      return { ok: false, stopped: 'no-source' };
    }
    // The tools first, by name, before anything is asked or run.
    const tools = ['cargo', 'node', 'npm'];
    const found = await Promise.all(tools.map(async (t) => [t, await this.ports.probe(t)] as const));
    const missing = found.filter(([, v]) => !v).map(([t]) => TOOL_HINT[t] ?? t);
    if (missing.length > 0) {
      void this.host.warn(`J.O.B.S cannot rebuild from source: ${missing.join('; ')} ${missing.length === 1 ? 'was' : 'were'} not found on this machine. Nothing was run.`);
      return { ok: false, stopped: 'missing-tools' };
    }

    const buildDir = nodePath.join(this.host.homeDir(), '.copilot', 'jobs-build');
    const base = baseVersion(this.host.extensionVersion());
    const localVersion = `${base}-local.${nextLocalNumber(buildDir, base)}`;
    const vsix = nodePath.join(buildDir, `jobs-${localVersion}.vsix`);
    const exe = this.host.platform() === 'win32' ? 'jobs-core.exe' : 'jobs-core';
    const platformKey = `${this.host.platform()}-${this.host.arch()}`;
    const targetDir = nodePath.join(buildDir, 'target');
    const bundled = nodePath.join(extDir, 'bin', platformKey, exe);

    const detail = [
      `Source: ${srcDir}`,
      `Result: ${vsix} (J.O.B.S ${localVersion})`,
      '',
      'This runs, in order:',
      '1. cargo build --release -p jobs-core (several minutes the first time)',
      `2. copies the built program into the extension's bin/${platformKey}`,
      '3. npm ci (only if dependencies are missing), then npm run build in the extension',
      `4. vsce package ${localVersion} to build the VSIX`,
      '',
      `It will not install anything: you are asked afterwards. A build made from edited source is marked "${LOCAL_BUILD_MARKER}" in the sidebar, Settings, trace and incident reports, with the SHA-256 of your patch: the safety rules (mode lock, never merge, secret scan, approvals, kill switch, budget) are compiled code, so they are then whatever your edit says.`,
      'Reinstalling the shipped J.O.B.S VSIX is always the way back. Every step writes to the J.O.B.S Rebuild output.',
    ].join('\n');
    const chosen = await this.host.modal('Rebuild J.O.B.S from the exposed source?', detail, [REBUILD_CANCEL, REBUILD_CONFIRM]);
    if (chosen !== REBUILD_CONFIRM) return { ok: false, stopped: 'cancelled' };

    this.host.showOutput();
    const log = (line: string) => this.host.output(line);
    log(`== J.O.B.S rebuild ${localVersion} (${platformKey}) ==`);
    const tail: string[] = [];
    const collect = (line: string) => {
      log(line);
      tail.push(line);
      if (tail.length > 60) tail.shift();
    };
    fs.mkdirSync(buildDir, { recursive: true });
    const steps: { label: string; run: () => Promise<number>; skip?: boolean }[] = [
      {
        label: 'Build jobs-core (release)',
        run: () => this.ports.run({ cmd: 'cargo', args: ['build', '--release', '-p', 'jobs-core'], cwd: srcDir, env: { CARGO_TARGET_DIR: targetDir } }, collect),
      },
      {
        label: `Copy the program into bin/${platformKey}`,
        run: async () => {
          try {
            fs.mkdirSync(nodePath.dirname(bundled), { recursive: true });
            fs.copyFileSync(nodePath.join(targetDir, 'release', exe), bundled);
            if (this.host.platform() !== 'win32') fs.chmodSync(bundled, 0o755);
            collect(`copied ${nodePath.join(targetDir, 'release', exe)} -> ${bundled}`);
            return 0;
          } catch (err) {
            collect(err instanceof Error ? err.message : String(err));
            return 1;
          }
        },
      },
      {
        label: 'Install extension dependencies (npm ci)',
        skip: fs.existsSync(nodePath.join(extDir, 'node_modules')),
        run: () => this.ports.run({ cmd: 'npm', args: ['ci'], cwd: extDir }, collect),
      },
      { label: 'Build the extension (npm run build)', run: () => this.ports.run({ cmd: 'npm', args: ['run', 'build'], cwd: extDir }, collect) },
      {
        label: 'Record the local build',
        run: async () => {
          try {
            const r = await this.sidecar.request<{ ok: boolean; error?: string }>('expose/markLocalBuild', { ...st.p, localVersion });
            if (!r.ok) collect(r.error ?? 'the sidecar refused to record the build');
            return r.ok ? 0 : 1;
          } catch (err) {
            collect(err instanceof Error ? err.message : String(err));
            return 1;
          }
        },
      },
      {
        label: 'Package the VSIX (vsce)',
        run: () =>
          this.ports.run({ cmd: 'npx', args: ['--no-install', 'vsce', 'package', localVersion, '--no-update-package-json', '--allow-missing-repository', '--out', vsix], cwd: extDir }, collect),
      },
    ];
    for (const step of steps) {
      if (step.skip) {
        log(`-- ${step.label}: skipped (already done)`);
        continue;
      }
      log(`-- ${step.label}`);
      tail.length = 0;
      const code = await step.run();
      if (code !== 0) {
        const report = this.writeReport(step.label, code, tail, localVersion);
        log(`!! ${step.label} failed (exit ${code}). Breakage report: ${report ?? 'could not be written'}`);
        const picked = await this.host.warn(
          `J.O.B.S rebuild failed at "${step.label}" (exit ${code}). Nothing was installed and your running J.O.B.S is unchanged.${report ? ' A breakage report was written; it stays on this machine.' : ''}`,
          ...(report ? [OPEN_REPORT] : []),
          SHOW_OUTPUT,
        );
        if (picked === OPEN_REPORT && report) await this.host.openFile(report);
        else if (picked === SHOW_OUTPUT) this.host.showOutput();
        return { ok: false, stopped: step.label, ...(report ? { report } : {}) };
      }
    }
    log(`== done: ${vsix} ==`);
    const picked = await this.host.info(
      `Built J.O.B.S ${localVersion} from your exposed source: ${vsix}. Installing it replaces the running J.O.B.S, which is then marked "${LOCAL_BUILD_MARKER}". Reinstalling the shipped VSIX is the way back.`,
      INSTALL_NOW,
      SHOW_VSIX,
    );
    if (picked === INSTALL_NOW) {
      await this.host.installVsix(vsix);
      const again = await this.host.info(`Installed J.O.B.S ${localVersion}. Reload the window to run it.`, RELOAD);
      if (again === RELOAD) await this.host.reloadWindow();
    } else if (picked === SHOW_VSIX) {
      await this.host.reveal(vsix);
    }
    return { ok: true, vsix, localVersion };
  }

  /** A local breakage report: the failed step, its exit code and the last lines of its output, with the home folder shortened. */
  private writeReport(step: string, code: number, tail: string[], localVersion: string): string | undefined {
    try {
      const home = this.host.homeDir();
      const scrub = (s: string) => s.split(home).join('~');
      const stamp = this.host.now().toISOString().replace(/[:.]/g, '-');
      const file = nodePath.join(this.host.reportsDir(), `rebuild-${stamp}.md`);
      fs.mkdirSync(this.host.reportsDir(), { recursive: true });
      fs.writeFileSync(
        file,
        [
          '# J.O.B.S rebuild from exposed source failed',
          '',
          `- Build: ${localVersion} on ${this.host.platform()}-${this.host.arch()}`,
          `- Step: ${step}`,
          `- Exit code: ${code}`,
          '- This report stays on this machine; nothing sends it anywhere.',
          '',
          '## Last output of the step',
          '',
          '```',
          ...tail.map(scrub),
          '```',
          '',
        ].join('\n'),
      );
      return file;
    } catch {
      return undefined;
    }
  }
}

/** The next `<n>` of `jobs-<base>-local.<n>.vsix` in `buildDir` (1 when none exists yet). */
export function nextLocalNumber(buildDir: string, base: string): number {
  let max = 0;
  try {
    for (const name of fs.readdirSync(buildDir)) {
      const m = new RegExp(`^jobs-${base.replace(/\./g, '\\.')}-local\\.(\\d+)\\.vsix$`).exec(name);
      if (m) max = Math.max(max, Number(m[1]));
    }
  } catch {
    // no build folder yet
  }
  return max + 1;
}
