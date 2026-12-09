// Which J.O.B.S bundle is loaded, and whether the installed manifest is behind the live source. `vscode`-free.

export interface LoadedBuild {
  kind: 'live' | 'shipped';
  path: string;
  /** ISO time the bundle file was written. */
  builtAt: string;
  version: string;
}

const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase();

/** A bundle inside the installed extension folder is the shipped one; any other is the live (exposed source) bundle. */
export function describeBuild(a: { bundlePath: string; extensionPath: string; mtimeMs: number; version: string }): LoadedBuild {
  const inside = norm(a.bundlePath).startsWith(norm(a.extensionPath).replace(/\/?$/, '/'));
  return { kind: inside ? 'shipped' : 'live', path: a.bundlePath, builtAt: Number.isFinite(a.mtimeMs) ? new Date(a.mtimeMs).toISOString() : '', version: a.version };
}

export function buildLine(b: LoadedBuild): string {
  const when = b.builtAt ? b.builtAt.slice(0, 16).replace('T', ' ') : 'unknown time';
  return `Loaded build: ${b.kind === 'live' ? 'live (your exposed source)' : 'shipped (the installed extension)'} ${b.version}, ${b.path}, built ${when}`;
}

interface Manifest {
  contributes?: { languageModelTools?: { name: string }[]; commands?: { command: string }[] };
}

export interface ManifestDrift {
  tools: string[];
  commands: string[];
}

/** What the live source contributes that the installed manifest does not: only these need the VSIX rebuilt. */
export function manifestDrift(installed: Manifest, source: Manifest): ManifestDrift {
  const have = (xs: readonly string[] | undefined): Set<string> => new Set(xs ?? []);
  const tools = have(installed.contributes?.languageModelTools?.map((t) => t.name));
  const commands = have(installed.contributes?.commands?.map((c) => c.command));
  return {
    tools: (source.contributes?.languageModelTools ?? []).map((t) => t.name).filter((n) => !tools.has(n)).sort(),
    commands: (source.contributes?.commands ?? []).map((c) => c.command).filter((n) => !commands.has(n)).sort(),
  };
}

/** The one note said at a live start, or undefined when the installed manifest is not behind. */
export function driftMessage(d: ManifestDrift): string | undefined {
  if (!d.tools.length && !d.commands.length) return undefined;
  const parts = [d.tools.length ? `tools ${d.tools.join(', ')}` : '', d.commands.length ? `commands ${d.commands.join(', ')}` : ''].filter(Boolean);
  return `Your live source adds ${parts.join(' and ')}, which the installed extension does not contribute. They will not appear until you rebuild the VSIX and reinstall it.`;
}

/** The budget status item's tooltip: the budget detail, then the loaded build line (shown only while `jobs.statusBar.budget` is on, the one status item left). */
export function tooltipWithBuild(detail: readonly string[], b: LoadedBuild | undefined): string {
  return b ? `${detail.join('\n')}\n\n${buildLine(b)}` : detail.join('\n');
}

let loaded: LoadedBuild | undefined;
let loadedAt = 0;

export function setLoadedBuild(b: LoadedBuild | undefined, at: number = Date.now()): void {
  loaded = b;
  loadedAt = at;
}

export function loadedBuild(): { build: LoadedBuild; at: number } | undefined {
  return loaded ? { build: loaded, at: loadedAt } : undefined;
}
