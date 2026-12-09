// In the editor: the blanket and its Turn off / Turn on commands, the roster runtime, and the Scaffold Agent chat's wiring.
// The old Agents page is gone (M5a): `jobs.openAgents` is the Agents screen (wizard/agentsPanel.ts).
// Wiring only (never imported by a test; the logic is engine.ts, manager.ts, blanket.ts and the files beside them).

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { askButtons } from '../cockpit/pageAskVscode.js';
import { isExposedNow } from '../expose/index.js';
import { readRouting } from '../live/settings.js';
import { listUserAgents } from './agents.js';
import { JOBS_HOME_DIR, mcpServerNames, type BlanketFsPort, type BlanketPaths, type SettingsPort } from './blanket.js';
import { RosterEngine, type RosterFs, type RosterHost, type RosterSidecar } from './engine.js';
import { parseJsonc } from './jsonc.js';
import { BlanketManager, type BlanketState, type Something } from './manager.js';
import { rosterRowOf } from './map.js';
import { setRosterRuntime } from './state.js';
import { registerAgentsScreen } from '../wizard/agentsPanel.js';
import { onAgentsMapChanged } from '../wizard/agentsRedraw.js';
import { makeScaffoldWrite, setScaffoldPort } from './scaffold.js';
import { wireIntegratedSync, wireRosterRefresh } from './refresh.js';
import { newAgentFlow, openScaffoldInEditor } from './scaffoldVscode.js';

const STATE_KEY = 'jobs.blanket.state';

class NodeFs implements BlanketFsPort, RosterFs {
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

class VsCodeSettings implements SettingsPort {
  getGlobal(key: string): unknown {
    return vscode.workspace.getConfiguration().inspect(key)?.globalValue;
  }
  async setGlobal(key: string, value: unknown): Promise<void> {
    await vscode.workspace.getConfiguration().update(key, value, vscode.ConfigurationTarget.Global);
  }
}

type ManagedSidecar = RosterSidecar & { onStateChanged(listener: (state: string) => void): void };

let manager: BlanketManager | undefined;
let engine: RosterEngine | undefined;

export function registerRoster(context: vscode.ExtensionContext, sidecar: ManagedSidecar, whenExposeSettled: () => Promise<unknown>): void {
  const nodeFs = new NodeFs();
  const home = os.homedir();
  const storage = context.globalStorageUri.fsPath;
  const paths: BlanketPaths = { jobsHome: path.join(home, JOBS_HOME_DIR), join: (...p) => path.join(...p) };
  const mapFile = path.join(storage, 'roster-map.json');
  const profileMcp = path.join(storage, '..', '..', 'mcp.json');
  const agentsDir = path.join(home, '.copilot', 'agents');

  const countDir = (dir: string) => nodeFs.readdir(path.join(home, dir)).length;
  const detect = (): Something => {
    const mcp = new Set<string>();
    for (const f of [profileMcp, path.join(home, '.copilot', 'mcp-config.json')]) {
      const text = nodeFs.readFile(f);
      if (text !== undefined) for (const n of mcpServerNames(parseJsonc(text))) mcp.add(n);
    }
    return {
      agents: listUserAgents(nodeFs, agentsDir, (...p) => path.join(...p)).map((a) => a.name),
      skills: countDir('.copilot/skills') + countDir('.agents/skills'),
      instructions: countDir('.copilot/instructions'),
      hooks: countDir('.copilot/hooks'),
      mcpServers: [...mcp].sort(),
    };
  };

  const modal = async (message: string, detail: string, buttons: string[]) => {
    // The first button was the modal's close affordance (Escape answered it): it is the card's Cancel, and a Cancel still answers it.
    const [safe, ...rest] = buttons;
    return (await askButtons(message, rest, { detail })) ?? safe;
  };

  manager = new BlanketManager({
    settings: new VsCodeSettings(),
    fs: nodeFs,
    paths,
    join: (...p) => path.join(...p),
    userAgentsDir: agentsDir,
    toolPrefix: context.extension.id,
    detect,
    getState: () => context.globalState.get<BlanketState>(STATE_KEY, 'unasked'),
    setState: async (s) => {
      await context.globalState.update(STATE_KEY, s);
    },
    integrated: () => engine?.integrated() ?? [],
    isExposed: () => isExposedNow(),
    modal,
    info: (m) => void vscode.window.showInformationMessage(m),
    warn: (m) => void vscode.window.showWarningMessage(m),
    now: () => new Date().toISOString(),
    log: (m) => console.log(m),
  });

  const repos = () => {
    const r = readRouting();
    return r.repos
      .filter((x) => x && typeof x.name === 'string' && x.name.trim())
      .map((x) => {
        const short = x.name.split('/').pop() ?? x.name;
        const candidates = [x.path, ...(r.searchRoots ?? []).map((root) => path.join(root, short))].filter((c): c is string => !!c);
        return { name: x.name, path: candidates.find((c) => nodeFs.exists(c)) };
      });
  };

  const host: RosterHost = {
    homeDir: () => home,
    now: () => new Date().toISOString(),
    repos,
    readMap: () => nodeFs.readFile(mapFile),
    writeMap: async (text) => {
      nodeFs.writeFile(mapFile, text);
    },
    fs: nodeFs,
    info: (m) => void vscode.window.showInformationMessage(m),
    warn: (m) => void vscode.window.showWarningMessage(m),
    blanket: () => manager!.view(),
    onIntegratedChanged: () => manager?.integratedChanged(),
    log: (m) => console.log(m),
  };
  engine = new RosterEngine(host, sidecar);
  setRosterRuntime({
    integrated: () => engine?.integrated() ?? [],
    liftBlanket: async () => {
      await manager!.lift();
    },
    reapplyBlanket: async () => {
      await manager!.onStart();
    },
    blanketOn: () => manager?.on() ?? false,
    rows: () =>
      Object.entries(engine?.map().repos ?? {})
        .map(([repo, e]) => ({ repo, ...rosterRowOf(e) }))
        .sort((a, b) => a.repo.localeCompare(b.repo)),
  });

  const guarded = (name: string, run: () => Promise<unknown>) => () => {
    run().catch((err: unknown) => {
      console.log(`[jobs-roster] ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
      void vscode.window.showWarningMessage(`J.O.B.S: ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  // The Scaffold Agent chat's three pieces for the LM tools (lmtools/core.ts): open the chat, the deterministic repo facts, and the confirmed file write.
  setScaffoldPort({
    open: async (repo, action) => {
      const out = await openScaffoldInEditor(repo, action);
      return out.ok ? `Opened the chat "${out.title}". The person continues there.` : `Could not open the chat "${out.title}": ${out.error ?? 'unknown'}`;
    },
    facts: (repo) => engine!.repoFacts(repo),
    write: makeScaffoldWrite({ writeAgentFile: (name, markdown) => engine!.writeAgentFile(name, markdown) }, (file) => {
      void Promise.resolve(vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file))).then(undefined, (err: unknown) => console.log(`[jobs-scaffold] could not open ${file}: ${err instanceof Error ? err.message : String(err)}`));
    }),
  });

  // The roster map is filled (and a repo mapped to a retired stack default migrated) once the sidecar is ready, and again each time the Agents screen opens.
  const refreshRoster = wireRosterRefresh(sidecar, engine!, (line) => console.log(line));

  // `jobs.openAgents` is the Agents screen (wizard/agentsPanel.ts). the old roster page and `jobs.scanRepoAgents` are retired.
  registerAgentsScreen(context, { repos: () => repos().map((r) => r.name), refresh: refreshRoster });
  // F4 (fall ruling 1): a pick on the Agents screen or through the configurator writes the map file directly; the engine reads it again and the manager syncs the mirror.
  context.subscriptions.push({ dispose: wireIntegratedSync(onAgentsMapChanged, () => engine, () => manager, (l) => console.log(l)) });
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.newAgent', guarded('New agent', async () => {
      await newAgentFlow(repos().map((r) => r.name));
    })),
    vscode.commands.registerCommand('jobs.turnOff', guarded('Turn off', async () => {
      await manager!.turnOff();
    })),
    vscode.commands.registerCommand('jobs.turnOn', guarded('Turn on', async () => {
      await manager!.turnOn();
    })),
  );

  let first = true;
  sidecar.onStateChanged((state) => {
    if (state !== 'ready' || !first) return;
    first = false;
    // After Expose has settled (an after-reinstall un-expose may have just run), the blanket decides what to do.
    void whenExposeSettled()
      .then(() => manager!.onStart())
      .then(() => manager!.mirror())
      .catch((err: unknown) => console.log(`[jobs-roster] start failed: ${err instanceof Error ? err.message : String(err)}`));
  });
}
