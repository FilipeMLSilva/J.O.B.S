// K02/K03 (Stage K): the agent roster, the blanket and the Hardline move, run headlessly with the REAL parts: the real sidecar and
// SidecarManager, the real RosterEngine / BlanketManager / ExposeEngine (extension/src/roster, extension/src/expose/core.ts), real files
// in the sandbox world's own home. Only VS Code is absent: user settings are held in memory and the dialogs answer from the script.
//   jobs-entry.mjs --config <file> roster-run
// The answers a scenario asserts on are printed to stdout once, at the end, as `[roster-run] key=value` lines.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarManager } from '../../extension/src/sidecarManager.js';
import { StubModelProvider } from '../../extension/src/modelProvider.js';
import { EXPOSE_CONFIRM_LABEL, ExposeEngine, RESTORE_LABEL, type ExposeHost } from '../../extension/src/expose/core.js';
import { BlanketManager, PUT_ON, type BlanketState } from '../../extension/src/roster/manager.js';
import { RosterEngine, type RosterHost } from '../../extension/src/roster/engine.js';
import { mcpServerNames, type BlanketFsPort, type SettingsPort } from '../../extension/src/roster/blanket.js';
import { listUserAgents } from '../../extension/src/roster/agents.js';
import { EMPTY_MAP, serializeMap, setAgent } from '../../extension/src/roster/map.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const err = (m: string) => process.stderr.write(`${m}\n`);

class NodeFs implements BlanketFsPort {
  readFile(file: string): string | undefined {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  }
  writeFile(file: string, text: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  mkdirp(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
  }
  remove(p: string): void {
    fs.rmSync(p, { recursive: true, force: true });
  }
  readdir(dir: string): string[] {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  }
  exists(p: string): boolean {
    return fs.existsSync(p);
  }
}

class MemorySettings implements SettingsPort {
  values = new Map<string, unknown>();
  getGlobal(key: string): unknown {
    return this.values.get(key);
  }
  async setGlobal(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, JSON.parse(JSON.stringify(value)));
  }
  dump(): string {
    return JSON.stringify([...this.values].sort(([a], [b]) => a.localeCompare(b)));
  }
}

function write(root: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

function tree(dir: string, base = dir, out: Record<string, string | null> = {}): Record<string, string | null> {
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    const rel = path.relative(base, p).replace(/\\/g, '/');
    if (fs.statSync(p).isDirectory()) {
      out[rel] = null;
      tree(p, base, out);
    } else out[rel] = fs.readFileSync(p, 'utf8');
  }
  return out;
}

export async function runRoster(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const rest = [...argv];
  const ci = rest.indexOf('--config');
  const configFile = ci >= 0 ? rest[ci + 1]! : undefined;
  const cfg = configFile ? (JSON.parse(fs.readFileSync(configFile, 'utf8')) as Record<string, unknown>) : {};
  const bundled = String(cfg['jobs.headless.sidecar'] ?? '');
  if (!bundled || !fs.existsSync(bundled)) throw new Error(`the sandbox sidecar ${bundled} does not exist`);
  void env;

  const home = os.homedir();
  const copilot = path.join(home, '.copilot');
  const lines: string[] = [];
  const out = (k: string, v: unknown) => lines.push(`[roster-run] ${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);

  const repos = path.join(home, 'repos');
  write(repos, 'web/package.json', '{"dependencies":{"next":"14.0.0"}}');
  write(repos, 'web/pnpm-lock.yaml', '');
  write(repos, 'infra/main.tf', '');
  write(repos, 'app/package.json', '{"dependencies":{"react-native":"0.74.0"}}');
  write(repos, 'payments/build.gradle.kts', '');
  write(repos, 'tool/pom.xml', '<project/>');
  write(copilot, 'config.json', '{"firstLaunchAt":"x"}');
  write(copilot, 'session-state/s1/events.jsonl', '{}\n');
  write(copilot, 'agents/alpha.agent.md', '---\nname: alpha\ndescription: a\n---\nAsk dev.person@corp.example.test before deploying.\n');
  write(copilot, 'agents/beta.agent.md', '---\nname: beta\ndescription: b\n---\nBeta.\n');
  write(copilot, 'agents/gamma.agent.md', '---\nname: gamma\ndescription: g\n---\nGamma.\n');
  write(copilot, 'skills/pdf/SKILL.md', 'skill');
  write(copilot, 'mcp-config.json', '{"mcpServers":{"notes":{}}}');
  const before = tree(copilot);

  const manager = new SidecarManager({
    resolveCommand: () => ({ command: bundled, args: ['serve'], cwd: path.dirname(bundled) }),
    modelProvider: new StubModelProvider(),
    backoff: { initialMs: 50, maxMs: 500, multiplier: 2, stableAfterMs: 5000 },
    log: (m) => err(`[sidecar] ${m}`),
  });
  const sidecar = { request: <T>(method: string, params: unknown) => manager.request<T>(method, params) };

  try {
    await manager.start();
    const nodeFs = new NodeFs();
    const settings = new MemorySettings();
    const settingsBefore = settings.dump();

    // ---- Adaptive: the roster scan and the map. the Agents page, its dropdown and Add New Definition are gone (a new agent is made in the Scaffold Agent chat);
    // the two agents of the person's the blanket mirrors are mapped as the Agents screen's picks leave them (the map file), so the engine starts from that file.
    let map: string | undefined = serializeMap(setAgent(setAgent(EMPTY_MAP, 'acme/app', 'alpha', 'yours', 'node+npm', '2026-10-13T10:00:00Z'), 'acme/payments', 'payments-agent', 'yours', 'kotlin+gradle', '2026-10-13T10:00:00Z'));
    write(copilot, 'agents/payments-agent.agent.md', '---\nname: payments-agent\ndescription: p\n---\nPayments.\n');
    const rosterHost: RosterHost = {
      homeDir: () => home,
      now: () => '2026-10-13T10:00:00Z',
      repos: () => ['web', 'infra', 'app', 'payments', 'tool'].map((n) => ({ name: `acme/${n}`, path: path.join(repos, n) })),
      readMap: () => map,
      writeMap: async (t) => {
        map = t;
      },
      fs: nodeFs,
      info: (m) => err(`[roster-run] info: ${m}`),
      warn: (m) => err(`[roster-run] warn: ${m}`),
      blanket: () => blanketManager.view(),
      onIntegratedChanged: () => blanketManager.integratedChanged(),
      log: () => undefined,
    };
    let state: BlanketState = 'unasked';
    const paths = { jobsHome: path.join(home, '.jobs'), join: (...p: string[]) => path.join(...p) };
    const detect = () => ({
      agents: listUserAgents(nodeFs, path.join(copilot, 'agents'), (...p) => path.join(...p)).map((a) => a.name),
      skills: nodeFs.readdir(path.join(copilot, 'skills')).length,
      instructions: 0,
      hooks: 0,
      mcpServers: mcpServerNames(JSON.parse(nodeFs.readFile(path.join(copilot, 'mcp-config.json')) ?? '{}')),
    });
    let exposed = false;
    const blanketManager = new BlanketManager({
      settings,
      fs: nodeFs,
      paths,
      join: paths.join,
      userAgentsDir: path.join(copilot, 'agents'),
      detect,
      getState: () => state,
      setState: async (s) => {
        state = s;
      },
      integrated: () => engine.integrated(),
      isExposed: () => exposed,
      modal: async () => PUT_ON,
      info: (m) => err(`[roster-run] info: ${m}`),
      warn: (m) => err(`[roster-run] warn: ${m}`),
      now: () => '2026-10-13T10:00:00Z',
      log: () => undefined,
    });
    const engine = new RosterEngine(rosterHost, sidecar);

    await engine.refresh();
    const scan = await sidecar.request<{ scan: { attributed: { agent: string; repos: string[] }[]; unhandled: { signature: string; repos: string[] }[] } }>('roster/scan', { repos: rosterHost.repos() });
    out('scan.attributed', scan.scan.attributed.map((g) => `${g.agent}:${g.repos.join('+')}`).sort().join(','));
    out('scan.unhandled', scan.scan.unhandled.map((g) => `${g.signature}:${g.repos.join('+')}`).sort().join(','));
    // the refresh fills the map: an unmapped repo with no compatible agent is J.O.B.S Dev, the fallback; the two the person mapped keep their agent
    out('fallback.web', `${engine.map().repos['acme/web']?.agent}:${engine.map().repos['acme/web']?.fallback === true}`);
    out('fallback.payments', engine.map().repos['acme/payments']?.agent ?? 'none');
    // an unknown stack ASKS: the facts the Scaffold Agent chat reads never guess a command
    const probe = await sidecar.request<{ result: { status: string; missing?: string[] } }>('roster/scaffold', { repos: [{ name: 'acme/payments', path: path.join(repos, 'payments') }] });
    out('unknown.status', probe.result.status);
    out('unknown.missing', (probe.result.missing ?? []).join(','));
    out('noJobsFolderYet', !fs.existsSync(path.join(copilot, 'jobs')));
    out('integrated', engine.integrated().join(','));

    // ---- the blanket
    await blanketManager.onStart();
    out('blanket.on', blanketManager.on());
    out('blanket.agentsFolderOff', JSON.stringify(settings.getGlobal('chat.agentFilesLocations')).includes('"~/.copilot/agents":false'));
    out('blanket.mcpNotSuppressed', settings.getGlobal('chat.mcp.deniedServers') === undefined); // VS Code has no user-level switch for MCP servers (found by the real-window E2E K01)
    const mirror = nodeFs.readdir(path.join(home, '.jobs', 'agents')).sort();
    out('blanket.mirror', mirror.join(','));
    out('blanket.originalsUntouched', Object.entries(before).every(([rel, text]) => text === null || fs.readFileSync(path.join(copilot, rel), 'utf8') === text));
    await blanketManager.turnOff();
    out('turnOff.settingsExactlyBack', settings.dump() === settingsBefore);
    out('turnOff.mirrorGone', !fs.existsSync(path.join(home, '.jobs')));
    await blanketManager.turnOn();
    out('turnOn.on', blanketManager.on());

    // ---- Expose: Hardline
    const pkg = path.join(home, 'pkg-source');
    write(pkg, 'Cargo.toml', '[workspace]\n');
    write(pkg, 'jobs-expose/agents/dev.agent.md', 'shipped dev\n');
    let marker = false;
    const modals: string[] = [];
    const exposeHost = (pick: string | undefined): ExposeHost => ({
      homeDir: () => home,
      extensionVersion: () => '2.0.0',
      enabled: () => false,
      configuredPath: () => '',
      setEnabled: async () => undefined,
      exposedMarker: () => marker,
      setExposedMarker: (_r, on) => {
        marker = on;
      },
      sourceDir: () => pkg,
      reloadWindow: async () => undefined,
      openUserSettings: async () => undefined,
      routeSeed: () => undefined,
      info: async (m) => void err(`[roster-run] info: ${m}`),
      warn: async (m) => void err(`[roster-run] warn: ${m}`),
      modal: async (_m, detail, buttons) => {
        modals.push(detail);
        return buttons.includes(RESTORE_LABEL) ? RESTORE_LABEL : pick;
      },
      hasUninstallMarker: () => false,
      clearUninstallMarker: () => undefined,
      reveal: async () => undefined,
      openFile: async () => undefined,
      openMarkdown: async () => undefined,
      log: () => undefined,
      integratedAgents: () => engine.integrated(),
      liftBlanket: async () => {
        await blanketManager.lift();
      },
      reapplyBlanket: async () => {
        await blanketManager.onStart();
      },
    });
    const treeBeforeExpose = tree(copilot);
    const exposeEngine = new ExposeEngine(exposeHost(EXPOSE_CONFIRM_LABEL), sidecar);
    out('expose.done', await exposeEngine.expose());
    exposed = true;
    out('expose.blanketLifted', !blanketManager.on() && settings.dump() === settingsBefore);
    out('expose.warningListsMoves', /6 item\(s\) of your ~\/\.copilot move to a backup \(2 adopted into J\.O\.B\.S; nothing is deleted\)/.test(modals[0] ?? ''));
    const adoptedDir = path.join(copilot, 'jobs', 'source', 'jobs-expose', 'agents');
    const integratedNames = engine.integrated();
    out('hardline.inJobsFolder', integratedNames.every((n) => fs.existsSync(path.join(adoptedDir, `${n}.agent.md`))));
    out('hardline.notIntegratedNotInJobsFolder', !fs.existsSync(path.join(adoptedDir, 'gamma.agent.md')));
    const backups = path.join(home, '.copilot-backups');
    const stamp = fs.readdirSync(backups)[0] ?? '';
    out('hardline.backupName', /-pre-expose$/.test(stamp));
    out('hardline.notIntegratedInBackup', fs.existsSync(path.join(backups, stamp, 'moved', 'agents', 'gamma.agent.md')));
    out('hardline.alienInBackup', fs.existsSync(path.join(backups, stamp, 'moved', 'skills', 'pdf', 'SKILL.md')) && fs.existsSync(path.join(backups, stamp, 'moved', 'mcp-config.json')));
    out('hardline.manifest', fs.existsSync(path.join(backups, stamp, 'manifest.json')));
    out('hardline.stateStays', fs.readFileSync(path.join(copilot, 'config.json'), 'utf8') === before['config.json'] && fs.existsSync(path.join(copilot, 'session-state', 's1', 'events.jsonl')));
    out('hardline.alienLeftCopilot', !fs.existsSync(path.join(copilot, 'skills', 'pdf')) && !fs.existsSync(path.join(copilot, 'mcp-config.json')));

    // ---- the Diff
    const diff = await sidecar.request<{ package?: { dir: string; adoptedAgents: string[]; changed: { path: string; change: string }[] } }>('expose/patchPackage', { home });
    const pk = diff.package;
    out('diff.adoptedCount', pk?.adoptedAgents.length ?? 0);
    out('diff.onlyNewAgentFiles', Boolean(pk) && pk!.changed.length === (pk?.adoptedAgents.length ?? -1) && pk!.changed.every((c) => c.change === 'added' && /^jobs-expose\/agents\/.+\.agent\.md$/.test(c.path)));
    const patch = pk ? fs.readFileSync(path.join(pk.dir, 'improvement.patch'), 'utf8') : '';
    out('diff.emailRedacted', !patch.includes('dev.person@corp.example.test') && /<email-\d+>/.test(patch));
    out('diff.listedAsAdopted', pk ? /Adopted user agents/.test(fs.readFileSync(path.join(pk.dir, 'WHAT-AND-WHY.md'), 'utf8')) : false);

    // ---- the way back: a reinstall clears the exposed folder; the restore offer puts the setup back
    fs.rmSync(path.join(copilot, 'jobs'), { recursive: true, force: true });
    out('restore.offered', await new ExposeEngine(exposeHost(undefined), sidecar).offerRestore());
    const restored = tree(copilot);
    out('restore.byteIdentical', Object.entries(treeBeforeExpose).every(([rel, text]) => restored[rel] === text));
    void treeBeforeExpose;
  } finally {
    manager.dispose();
  }
  process.stdout.write(lines.join('\n') + '\n');
  return 0;
}
