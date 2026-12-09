// The roster engine. `vscode`-free: every effect goes through the host and the sidecar.
//
// - `refresh()` scans the configured repos (the sidecar classifies the stacks; everything else is unhandled), then fills the repo map with J.O.B.S Dev
//   where no agent is compatible and migrates a repo still mapped to a retired stack default (`applyFallback`). Its production callers are in
//   roster/refresh.ts: once the sidecar is ready, and when the Agents screen opens.
// - 2.5.1 M5a-fix: the old dropdown (`choose`) and the page's view (`view`, `deriveRosterView`) are gone: the Agents screen writes picks itself (slotWrites.ts).
// - a NEW agent is made in the Scaffold Agent chat (roster/scaffold.ts). The engine only offers that chat its two plain
//   pieces: `repoFacts` (the deterministic probe, no model) and `writeAgentFile` (a free name in `~/.copilot/agents`, nothing overwritten).
// - Drift is only ever PROPOSED; accepting is the person's action.

import * as nodePath from 'node:path';
import { cleanAgentName } from './agentName.js';
import { DEFAULT_AGENT_INFO, FALLBACK_AGENT, RETIRED_STACK_DEFAULTS, type AgentFsPort } from './agents.js';
import { acceptProposal, keepAgent, proposeRemaps, type DriftProposal } from './drift.js';
import { clearRepo, integratedAgents, parseMap, serializeMap, setFallback, type ParsedMap, type RosterMap } from './map.js';
import type { BlanketView, ScanRow } from './view.js';

export interface RosterSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface RosterFs extends AgentFsPort {
  writeFile(file: string, text: string): void;
  mkdirp(dir: string): void;
  exists(path: string): boolean;
}

export interface RosterHost {
  homeDir(): string;
  now(): string;
  /** The configured repos with the checkout path when it could be found. */
  repos(): { name: string; path: string | undefined }[];
  readMap(): string | undefined;
  writeMap(text: string): Promise<void>;
  fs: RosterFs;
  info(message: string): void;
  warn(message: string): void;
  blanket(): BlanketView;
  /** The integrated agents changed: the blanket's mirror has to follow. */
  onIntegratedChanged?(integrated: string[]): Promise<void> | void;
  log(message: string): void;
}

interface ScanAnswer {
  repos: { repo: string; exists: boolean; stack: { id: string; signature: string; evidence: string[] }; probe: { buildCommand?: string; testCommand?: string; lintCommand?: string } }[];
  scan: { attributed: { agent: string | null; repos: string[] }[]; unhandled: { signature: string; repos: string[] }[] };
}

export interface ScaffoldAnswer {
  name: string;
  stack: { id: string; signature: string; evidence: string[] };
  result:
    | { status: 'ready'; name: string; markdown: string }
    | { status: 'needs-commands'; missing: string[]; suggestions: { build?: string; test?: string; lint?: string } };
}

export class RosterEngine {
  private scanRows: ScanRow[] = [];
  private parsed: ParsedMap;

  constructor(
    private readonly host: RosterHost,
    private readonly sidecar: RosterSidecar,
  ) {
    this.parsed = parseMap(host.readMap());
  }

  agentsDir(): string {
    return nodePath.join(this.host.homeDir(), '.copilot', 'agents');
  }

  map(): RosterMap {
    return this.parsed.map;
  }

  /** Reads the map file again (the Agents screen and the configurator write it directly): `integrated()` then reflects the picks made there. */
  reloadMap(): void {
    this.parsed = parseMap(this.host.readMap());
  }

  integrated(): string[] {
    return integratedAgents(this.parsed.map);
  }

  /** Scan the configured repos. A repo with no checkout path is listed as not detectable. */
  async scan(): Promise<ScanRow[]> {
    const repos = this.host.repos();
    const withPath = repos.filter((r) => r.path);
    const byRepo = new Map<string, { exists: boolean; signature: string; agent: string | null }>();
    if (withPath.length > 0) {
      const answer = await this.sidecar.request<ScanAnswer>('roster/scan', { repos: withPath.map((r) => ({ name: r.name, path: r.path })) });
      const agentOf = new Map<string, string | null>();
      // The sidecar still attributes a stack to a retired default name: that is no agent any more, so the repo has none of its own.
      for (const g of answer.scan.attributed) for (const repo of g.repos) agentOf.set(repo, g.agent !== null && RETIRED_STACK_DEFAULTS.includes(g.agent) ? null : g.agent);
      for (const r of answer.repos) byRepo.set(r.repo, { exists: r.exists, signature: r.stack.signature, agent: agentOf.get(r.repo) ?? null });
    }
    this.scanRows = repos.map((r) => {
      const hit = byRepo.get(r.name);
      return { repo: r.name, exists: hit?.exists ?? false, signature: hit?.signature ?? 'unknown', agent: hit?.agent ?? null };
    });
    return this.scanRows;
  }

  /** J.O.B.S Dev fits every stack: a stack with no agent of its own is J.O.B.S Dev's, for the drift as for the fallback. */
  drift(): DriftProposal[] {
    return proposeRemaps(
      this.parsed.map,
      this.scanRows.map((r) => ({ repo: r.repo, exists: r.exists, signature: r.signature, agent: r.agent ?? FALLBACK_AGENT })),
    );
  }

  /**
   */
  async applyFallback(): Promise<string[]> {
    // A saved map that could not be read is not trusted: nothing is written over it until the person picks again (its warning stays shown).
    if (this.parsed.warning) return [];
    let map = this.parsed.map;
    // A repo still mapped to a retired stack default (a J.O.B.S default, never one of the person's own) falls back to J.O.B.S Dev, said once:
    // the map entry is replaced, so the next refresh finds nothing to say.
    const retired: string[] = [];
    for (const [repo, entry] of Object.entries(map.repos)) {
      if (entry.source !== 'default' || !RETIRED_STACK_DEFAULTS.includes(entry.agent)) continue;
      map = setFallback(map, repo, FALLBACK_AGENT, entry.signature, this.host.now());
      retired.push(`${repo} (was ${entry.agent})`);
    }
    if (retired.length > 0) {
      await this.save(map);
      const line = `${retired.join(', ')}: the stack agents were retired, so J.O.B.S Dev works ${retired.length === 1 ? 'it' : 'them'} now. Pick another agent in the Agents view if you want one.`;
      this.host.log(`[jobs-roster] ${line}`);
      this.host.info(`J.O.B.S: ${line}`);
    }
    const set: string[] = [];
    for (const r of this.scanRows) {
      if (!r.exists || r.agent !== null || map.repos[r.repo]) continue;
      map = setFallback(map, r.repo, FALLBACK_AGENT, r.signature, this.host.now());
      set.push(r.repo);
    }
    if (set.length > 0) {
      await this.save(map);
      this.host.log(`[jobs-roster] J.O.B.S Dev set for ${set.length} repo(s) with no compatible agent: ${set.join(', ')}`);
    }
    return set;
  }

  /** Scan, then fill the map: J.O.B.S Dev where no agent is compatible, and the retired-default migration. Throws when the sidecar does (roster/refresh.ts catches). */
  async refresh(): Promise<void> {
    // The Agents screen writes the map file itself (slot picks): read it again, so a save here never puts back an older copy over a pick.
    this.parsed = parseMap(this.host.readMap());
    await this.scan();
    // The scan is a sidecar call that can take seconds: a pick the screen wrote meanwhile must survive the save below, so read the file again after it.
    this.parsed = parseMap(this.host.readMap());
    await this.applyFallback();
  }

  private async save(map: RosterMap): Promise<void> {
    const before = this.integrated().join('\n');
    this.parsed = { map };
    await this.host.writeMap(serializeMap(map));
    if (this.integrated().join('\n') !== before) await this.host.onIntegratedChanged?.(this.integrated());
  }

  async unmap(repo: string): Promise<void> {
    await this.save(clearRepo(this.parsed.map, repo));
  }

  async acceptDrift(repo: string): Promise<boolean> {
    const p = this.drift().find((d) => d.repo === repo);
    if (!p || p.toAgent === null) return false;
    await this.save(acceptProposal(this.parsed.map, p, this.host.now()));
    return true;
  }

  async keepAgent(repo: string): Promise<boolean> {
    const p = this.drift().find((d) => d.repo === repo);
    if (!p) return false;
    await this.save(keepAgent(this.parsed.map, p, this.host.now()));
    return true;
  }

  /** A name nobody has: not a J.O.B.S default, not `jobs-...`, not an existing file in `~/.copilot/agents`. */
  uniqueName(base: string): string {
    const taken = (n: string) => DEFAULT_AGENT_INFO.some((d) => d.name === n) || this.host.fs.exists(nodePath.join(this.agentsDir(), `${n}.agent.md`));
    let name = base.startsWith('jobs-') ? `my-${base}` : base;
    if (!taken(name)) return name;
    let n = 2;
    while (taken(`${name}-${n}`)) n += 1;
    name = `${name}-${n}`;
    return name;
  }

  /**
   * The deterministic floor of repo facts the Scaffold Agent chat can call (`jobs_agentFacts`): the stack the sidecar probe detected,
   * its evidence, and the build/test commands J.O.B.S found, or the ones it is missing (it never guesses them). No model call.
   */
  async repoFacts(repo: string): Promise<string> {
    const entry = this.host.repos().find((r) => r.name === repo);
    if (!entry) return `J.O.B.S has no repo called ${repo} in its list, so it has no facts for it.`;
    if (!entry.path) return `${repo} has no checkout on this machine, so J.O.B.S has no facts for it.`;
    const a = await this.sidecar.request<ScaffoldAnswer>('roster/scaffold', { repos: [{ name: repo, path: entry.path }] });
    return factsText(a);
  }

  /**
   * Writes a drafted agent file to `~/.copilot/agents`, where the person's own agents live. The name is made free
   * (`uniqueName`) and a file is never overwritten; the front matter's `name:` follows the free name. Returns the name and the file.
   */
  writeAgentFile(base: string, markdown: string): { name: string; file: string; requested: string } {
    const clean = cleanAgentName(base);
    if (!clean) throw new Error('the agent needs a name (letters, digits and dashes)');
    if (!markdown.trim()) throw new Error('the agent file is empty');
    const name = this.uniqueName(clean);
    const file = nodePath.join(this.agentsDir(), `${name}.agent.md`);
    this.host.fs.mkdirp(this.agentsDir());
    if (this.host.fs.exists(file)) throw new Error(`${file} appeared while it was being written, so nothing was written`);
    // only the front matter's own `name:` line follows the free name (a body line that starts with `name:` is left alone); no front matter gets one
    const front = /^(---\r?\n)([\s\S]*?)(\r?\n---)/;
    const text = front.test(markdown)
      ? markdown.replace(front, (_all: string, open: string, fm: string, close: string) => `${open}${/^name:/m.test(fm) ? fm.replace(/^name:[^\r\n]*/m, `name: ${name}`) : `name: ${name}\n${fm}`}${close}`)
      : `---\nname: ${name}\n---\n${markdown}`;
    this.host.fs.writeFile(file, text.endsWith('\n') ? text : `${text}\n`);
    return { name, file, requested: clean };
  }
}

/** The facts text of a scaffold answer: the stack and its evidence, then the commands (or what is missing). */
export function factsText(a: ScaffoldAnswer): string {
  const lines = [`Stack signature: ${a.stack.signature}`, ...a.stack.evidence.map((e) => `- ${e}`)];
  if (a.result.status === 'ready') lines.push('', 'The build and test commands J.O.B.S detected are in this template (a floor to start from):', a.result.markdown);
  else lines.push('', `J.O.B.S did not detect the ${a.result.missing.join(' and ')} command. It never guesses one: ask the person.`, ...Object.entries(a.result.suggestions).filter(([, v]) => v).map(([k, v]) => `- suggestion for ${k}: ${String(v)}`));
  return lines.join('\n');
}
