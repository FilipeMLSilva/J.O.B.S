// The `vscode` side of the configurator's ports (wiring only, never imported by a test; the logic is configCatalog.ts and configTools.ts).
// `configuratorDeps(context)` is spread into `setupDeps` in lmtools/register.ts. The Agents screen's own handlers do the writes (wizard/agentsCore.ts),
// so a chat assignment and a click on the screen take the same path; this file only builds the ports that screen's host (wizard/agentsPanel.ts) builds.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { currentMode } from '../mode/statusBar.js';
import { listUserAgents } from '../roster/agents.js';
import { parseMap, serializeMap, type RosterMap } from '../roster/map.js';
import type { AgentsPorts } from '../wizard/agentsCore.js';
import { probeCopilotModels, reprobeText, type CopilotModelProbe } from '../wizard/modelChoices.js';
import type { SettingsExtras } from '../wizard/settingsHtml.js';
import { buildDefs } from '../wizard/settingsModel.js';
import { VsCodeSettingsStore } from '../wizard/settingsPanel.js';
import { VsCodeCopilotPort } from '../wizard/vscodePorts.js';
import type { ConfigPorts, DocEntry } from './configCatalog.js';
import { setCardDefs } from './setupTools.js';
import { PROJECTS_SETTING, setCardProjects } from './projectTools.js';
import { agentsMapChanged } from '../wizard/agentsRedraw.js';
import { fsReaders } from '../knowledge/noticeFs.js';
import { fsNoticeMemoryPort } from '../knowledge/noticeMemory.js';
import { readRouting } from '../live/settings.js';

function docsOf(dir: string): DocEntry[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.md'))
      .sort()
      .map((name) => {
        const first = fs.readFileSync(path.join(dir, name), 'utf8').split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
        return { name, summary: first.replace(/^#+\s*/, '').trim().slice(0, 100) };
      });
  } catch {
    return [];
  }
}

export function configuratorDeps(context: vscode.ExtensionContext): { config: ConfigPorts } {
  setCardDefs(buildDefs(context.extension.packageJSON?.contributes?.configuration));
  setCardProjects(() => new VsCodeSettingsStore().read(PROJECTS_SETTING).value);
  const mapFile = path.join(context.globalStorageUri.fsPath, 'roster-map.json');
  const agentsDir = path.join(os.homedir(), '.copilot', 'agents');
  const extras: SettingsExtras = {};
  const port = new VsCodeCopilotPort();
  const readMap = (): RosterMap => parseMap(fs.existsSync(mapFile) ? fs.readFileSync(mapFile, 'utf8') : undefined).map;
  const agents: AgentsPorts = {
    store: new VsCodeSettingsStore(),
    readMap,
    writeMap: (m) => {
      fs.mkdirSync(path.dirname(mapFile), { recursive: true });
      fs.writeFileSync(mapFile, serializeMap(m));
      agentsMapChanged(); // M6 item 4: an open Agents screen redraws (the map file fires no configuration event)
    },
    userAgents: () =>
      listUserAgents(
        { readdir: (d) => { try { return fs.readdirSync(d); } catch { return []; } }, readFile: (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return undefined; } } },
        agentsDir,
        (...p) => path.join(...p),
      ).map((a) => a.name),
    mode: () => currentMode() ?? 'dev',
    extras,
  };
  const docsDir = path.join(context.extensionUri.fsPath, 'media', 'docs');
  return {
    config: {
      agents,
      models: async () => {
        if (extras.copilotModels === undefined) extras.copilotModels = await probeCopilotModels(port);
        return extras.copilotModels as CopilotModelProbe;
      },
      reprobe: async () => {
        const before = extras.copilotModels;
        const after = await probeCopilotModels(port);
        extras.copilotModels = after;
        return { models: after, text: reprobeText(before, after) };
      },
      docs: () => docsOf(docsDir),
      notice: {
        // The roster's repositories, found the way roster/register.ts finds them: the configured path, else a folder of the same name beside the workspace.
        repos: () => {
          const r = readRouting();
          return r.repos
            .filter((x) => x && typeof x.name === 'string' && x.name.trim())
            .map((x) => {
              const shortName = x.name.split('/').pop() ?? x.name;
              const candidates = [x.path, ...(r.searchRoots ?? []).map((root) => path.join(root, shortName))].filter((c): c is string => !!c);
              return { name: x.name, path: candidates.find((c) => fs.existsSync(c)) };
            });
        },
        readers: (p) => fsReaders(p),
        memory: fsNoticeMemoryPort(path.join(context.globalStorageUri.fsPath, 'notice-memory.json')),
      },
    },
  };
}
