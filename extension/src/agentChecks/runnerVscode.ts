// The `vscode` wiring of the agent checks (ruling 5: host only). The `ask` is the PRODUCTION path: `getModelServices().provider.requestCompletion` (the
// `RoutedLmProvider`: role to model, probe, same-family fallback, and `credits.guard` which throws a `CreditCapError` at a cap), pinned to the model the step resolves
// to. Slot resolution is `roster/slots.ts` `resolveSlots`; the J.O.B.S default agent of a step is its own agent file (agents/jobs-*.agent.md).
// `registerAgentChecks` builds the deps and registers the "Refresh agent check baselines" command; calling it, the `jobs_checkAgent` entry in LM_TOOLS and the
// `package.json` declarations are pending edits (lmtools/register.ts, extension/package.json, extension.ts are other territories).

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { suspendedReason } from '../autonomy/state.js';
import { askButtons } from '../cockpit/pageAskVscode.js';
import { SLOT_IDS, type ModelRole as ContractRole, type SlotId } from '../contract/types.js';
import { planModeInstructions } from '../devagent/pipeline/planContract.js';
import { selfModeInstructions } from '../devagent/pipeline/selfMode.js';
import { getModelServices } from '../models/register.js';
import { DEFAULT_AGENT_INFO, FALLBACK_AGENT } from '../roster/agents.js';
import { EMPTY_MAP, type RosterMap } from '../roster/map.js';
import { DEFAULT_MODELS } from '../models/roles.js';
import { SLOT_MODEL_ROLE } from '../roster/slots.js';
import { folderFixtureSource } from './fixtures.js';
import { resolveForChecks } from './pick.js';
import { CHECKABLE_SLOTS, isCheckableSlot, type CheckableSlot } from './types.js';
import { sharedCheckStore, STORE_FILE } from './store.js';
import { userFileFor } from './userFile.js';
import { refreshBaselinesAfterConfirm, type AgentText, type CheckDeps } from './tool.js';

export const REFRESH_BASELINES_COMMAND = 'jobs.refreshAgentCheckBaselines';

/** The provider's roles are not the contract's: `review` runs on `plan` (host.ts buildSelfReviewer), `cheap` on `light`. */
const providerRole = (r: ContractRole): 'plan' | 'development' | 'light' => (r === 'plan' || r === 'review' ? 'plan' : r === 'cheap' ? 'light' : 'development');

const stripFrontMatter = (text: string): string => text.replace(/^---[\s\S]*?\n---\r?\n/, '');

/** `agent: [slots]` of an agent file's front matter (`jobs: { slots: [review, ...] }`, contract section 7): inline list or a YAML list under `slots:`. */
export function declaredSlots(markdown: string): SlotId[] {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1];
  if (!fm) return [];
  const inline = /\bslots:\s*\[([^\]]*)\]/.exec(fm)?.[1];
  const found: string[] = inline ? inline.split(',') : [];
  if (!inline) {
    const block = /\bslots:\s*\r?\n((?:\s+-\s*\S.*\r?\n?)+)/.exec(fm)?.[1];
    if (block) for (const l of block.split(/\r?\n/)) found.push(l.replace(/^\s*-\s*/, ''));
  }
  const names = found.map((s) => s.trim().replace(/^['"]|['"]$/g, ""));
  return SLOT_IDS.filter((id) => names.includes(id));
}

export interface AgentChecksHost {
  extensionPath: string;
  /** J.O.B.S storage (the result file lives here). */
  storagePath: string;
  /** The extension's agents folder (jobs-*.agent.md). */
  agentsDir: string;
  secretScan(text: string): Promise<boolean>;
  /** The roster map (the repo level of slot resolution); absent: no repo level. */
  readMap?: () => RosterMap;
  trace(line: string): void;
  /** Called after check results were stored (a `jobs_checkAgent` run, a baseline refresh): an open Agents screen reads them again. Never needs to throw-guard. */
  onChecked?: () => void;
}

/** The part of the deps that only READS (fixtures, the result store, the agent's file): no model services needed, so the Agents screen can draw its check line as soon as it opens. */
export type ReadCheckDeps = Pick<CheckDeps, 'fixtures' | 'store' | 'agentText' | 'defaultText'>;

export function buildReadDeps(host: AgentChecksHost): ReadCheckDeps & { userFile(name: string): string | undefined } {
  const userDir = join(homedir(), '.copilot', 'agents');
  const userFile = (name: string): string | undefined => userFileFor(userDir, name);
  const defaultFile = async (slot: CheckableSlot): Promise<AgentText> => {
    const file = { planning: 'jobs-planner', development: 'jobs-developer', review: 'jobs-review', tests: undefined }[slot];
    const text = file ? await readFile(join(host.agentsDir, `${file}.agent.md`), 'utf8').catch(() => '') : '';
    const instructions = slot === 'planning' ? planModeInstructions(text) : slot === 'review' ? selfModeInstructions(text) : slot === 'development' ? stripFrontMatter(text).trim() : undefined;
    return { text: text || `default:${slot}`, ...(instructions ? { instructions } : {}) };
  };
  const isDefaultName = (n: string): boolean => n === 'Default' || n === FALLBACK_AGENT || DEFAULT_AGENT_INFO.some((d) => d.name === n) || /^jobs-/.test(n);
  return {
    userFile,
    fixtures: folderFixtureSource(host.extensionPath),
    // ONE store per storage path, shared by every deps object built (a run and a baseline refresh finishing together queue behind each other)
    store: sharedCheckStore(join(host.storagePath, STORE_FILE)),
    async agentText(agent, slot) {
      const file = userFile(agent);
      if (file && existsSync(file)) {
        const text = await readFile(file, 'utf8').catch(() => undefined);
        return text === undefined ? undefined : { text, instructions: stripFrontMatter(text).trim() };
      }
      return isDefaultName(agent) ? defaultFile(slot) : undefined;
    },
    defaultText: defaultFile,
  };
}

export function buildCheckDeps(host: AgentChecksHost): CheckDeps | undefined {
  const services = getModelServices();
  if (!services) return undefined;
  const read = buildReadDeps(host);
  const userFile = read.userFile;
  // the SAME resolution the Agents screen reads the results with (pick.ts): one assembly for the key's agent and model
  const resolveFor = (repo?: string) => resolveForChecks(vscode.workspace.getConfiguration('jobs.agents').get('slots'), host.readMap?.() ?? EMPTY_MAP, repo);

  return {
    fixtures: read.fixtures,
    store: read.store,
    ask: {
      async ask(prompt, meta) {
        // The same call the pipeline makes: kill switch first, then the routed provider (its credit guard throws a CreditCapError at a cap), pinned to the step's model.
        if (suspendedReason() !== undefined) throw new Error('the kill switch is engaged, so nothing was sent to the model');
        const role = providerRole(meta.role);
        const r = await services.provider.requestCompletion({ prompt, modelRole: role, ...(meta.model ? { model: meta.model, modelSource: 'prompt' } : {}) });
        const probe = services.book.get(role) ?? services.book.last(role);
        return { text: r.text, ...(probe?.resolved ? { model: probe.resolved.id } : {}), ...(probe?.status === 'fell-back' ? { note: `the wanted model was not available (${probe.reason})` } : {}) };
      },
      scan: (text) => host.secretScan(text),
      killed: () => suspendedReason(),
    },
    async targets(agent, slot) {
      const out: { slot: string; model: string }[] = [];
      const consider = (res: ReturnType<typeof resolveFor>): void => {
        for (const id of SLOT_IDS) if ((!slot || slot === id) && res[id].agent === agent) out.push({ slot: id, model: res[id].model });
      };
      consider(resolveFor());
      for (const repo of Object.keys((host.readMap?.() ?? EMPTY_MAP).repos)) consider(resolveFor(repo));
      const file = userFile(agent);
      if (file && existsSync(file)) {
        const res = resolveFor();
        for (const id of declaredSlots(await readFile(file, 'utf8').catch(() => ''))) if (!slot || slot === id) out.push({ slot: id, model: res[id].model });
      }
      const wanted = SLOT_IDS.find((id) => id === slot);
      if (wanted && !out.some((t) => t.slot === wanted)) out.push({ slot: wanted, model: resolveFor()[wanted].model });
      return out;
    },
    agentText: read.agentText,
    defaultText: read.defaultText,
    async baselineTargets() {
      const out: { slot: string; model: string }[] = [];
      for (const slot of CHECKABLE_SLOTS) {
        out.push({ slot, model: resolveFor()[slot].model });
        out.push({ slot, model: DEFAULT_MODELS[SLOT_MODEL_ROLE[slot]] });
        for (const repo of Object.keys((host.readMap?.() ?? EMPTY_MAP).repos)) out.push({ slot, model: resolveFor(repo)[slot].model });
      }
      return out;
    },
    notify: (line) => void vscode.window.showInformationMessage(`J.O.B.S: ${line}`),
    ...(host.onChecked ? { changed: host.onChecked } : {}),
  };
}

/** Registers "J.O.B.S: Refresh agent check baselines" and returns the deps getter the `jobs_checkAgent` tool reads (built per call: the model services come up after activation) and the read-only getter the Agents screen reads (no model services needed). */
export function registerAgentChecks(host: AgentChecksHost): { deps: () => CheckDeps | undefined; readDeps: () => ReadCheckDeps; disposable: vscode.Disposable } {
  const deps = (): CheckDeps | undefined => buildCheckDeps(host);
  const readDeps = (): ReadCheckDeps => buildReadDeps(host);
  const disposable = vscode.commands.registerCommand(REFRESH_BASELINES_COMMAND, async (slot?: unknown) => {
    const d = deps();
    if (!d) {
      void vscode.window.showWarningMessage('J.O.B.S: the model services are not up yet, so no baseline was measured.');
      return;
    }
    const only = typeof slot === 'string' && isCheckableSlot(slot) ? slot : undefined;
    const text = await refreshBaselinesAfterConfirm(
      d,
      async (estimate) => (await askButtons(`J.O.B.S: ${estimate}`, ['Run'])) === 'Run',
      only,
    );
    host.trace(`[jobs-agentchecks] ${text.replace(/\n/g, ' | ')}`);
    void vscode.window.showInformationMessage(`J.O.B.S: ${text.split('\n')[0] ?? ''}${text.includes('\n') ? ' (details in the J.O.B.S log)' : ''}`);
  });
  return { deps, readDeps, disposable };
}
