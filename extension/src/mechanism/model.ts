// The Mechanism view's model: what the sidecar's `expose/mechanism` answers
// (jobs-expose/src/mechanism.rs), turned into the rows the page draws. Pure and
// `vscode`-free. When the mechanism is exposed every row comes from the exposed
// files (prompt files, models.json, repos.json, the manifest hashes); in the
// contained mode the same layout shows the built-in definitions, read-only.

import { EXPOSED_MARKER, LOCAL_BUILD_MARKER, localBuildMarker } from '../expose/core.js';
import { composeMarker } from '../expose/liveBinary.js';
import { ROLE_PURPOSE } from '../models/roles.js';
import type { ModelsStatus } from '../models/status.js';
import { reconcileDevStages } from './devSteps.js';
import { deriveApprovalRows, type ApprovalRowView, type AutonomyInfo } from './approvals.js';

export type RoleState = 'built-in' | 'default' | 'edited' | 'fell-back';

export interface MechanismData {
  exposed: boolean;
  /** Live mode: the exposed source is what runs (set by the panel from the live engine, not by the sidecar). */
  live?: boolean;
  root: string | null;
  modes: { id: string; title: string; stages: { id: string; label: string; role: string | null; note: string }[] }[];
  roles: { id: string; title: string; purpose: string; file: string; model: string; modelRole?: string | null; state: RoleState; problem: string | null }[];
  agents: { role: string; file: string; state: RoleState; problem: string | null }[];
  repos: { name: string; profile: string | null; agent: string; model: string; codeDestination: 'coding-agent' | 'local' }[];
  defaultRepo: string | null;
  fellBack: { file: string; problem: string }[];
  editedCount: number;
}

/** Colour is state only: edited is `working`, fell back is `degraded`, the rest carry no hue. */
export type StateTone = 'none' | 'working' | 'degraded';

export interface StageView {
  label: string;
  note: string;
  /** `undefined` for a stage that never asks a model. */
  role?: { id: string; file: string; model: string; state: RoleState; stateLabel: string; tone: StateTone; problem?: string };
}

/** The agent roster as the Mechanism view shows it (read from the map in J.O.B.S's storage). */
export interface RosterInput {
  rows: { repo: string; agent: string; source: 'default' | 'yours' }[];
  blanketOn: boolean;
}

export interface MechanismView {
  /** `Adaptive Mechanism` before Expose, `Hardline Mechanism` after. */
  mechanismName: string;
  /** The agent roster: which agent works in which repo, and whether it is J.O.B.S's or yours (integrated). */
  roster: { repo: string; agent: string; tag: string }[];
  rosterNote: string;
  exposed: boolean;
  /** `Exposed mechanism: test environment` while exposed, else empty. */
  marker: string;
  headline: string;
  detail: string;
  root?: string;
  modes: { id: string; title: string; stages: StageView[] }[];
  agents: { role: string; file: string; state: RoleState; stateLabel: string; tone: StateTone }[];
  repos: { name: string; profile: string; agent: string; model: string; code: string; local: boolean }[];
  reposNote: string;
  defaultRepo?: string;
  fellBack: { file: string; problem: string }[];
  /** Stage H1: each human-in-the-loop step as asks / autonomous / guard-blocked. */
  approvals: ApprovalRowView[];
  /** Each model role, the model it wants, the exact id it resolved to, and why it fell back. */
  modelRoles: ModelRoleView[];
  summaryNote: string;
}

export interface ModelRoleView {
  role: string;
  purpose: string;
  wanted: string;
  /** The exact id found, or `not probed yet` / `none available`. */
  resolved: string;
  stateLabel: string;
  tone: StateTone;
  reason: string;
  requestsToday: number;
}

const LABEL: Record<RoleState, string> = {
  'built-in': 'built-in',
  default: 'default',
  edited: 'edited',
  'fell-back': 'fell back to built-in',
};
const TONE: Record<RoleState, StateTone> = { 'built-in': 'none', default: 'none', edited: 'working', 'fell-back': 'degraded' };

/** Set when the running J.O.B.S is the one rebuilt from edited source (its version is `<n>-local.<k>` and the folder's record names it). */
export interface LocalBuildInfo {
  patchSha256?: string;
}

export function deriveMechanismView(data: MechanismData, local?: LocalBuildInfo, autonomy: AutonomyInfo = { autonomous: false }, models?: ModelsStatus, roster?: RosterInput): MechanismView {
  const roles = new Map(data.roles.map((r) => [r.id, r]));
  const modes = data.modes.map((m) => ({
    id: m.id,
    title: m.title,
    // The Dev mode's pipeline steps come from devagent/pipeline/steps.ts, not from the list the engine sent (devSteps.ts).
    stages: (m.id === 'dev' ? reconcileDevStages(m.stages) : m.stages).map<StageView>((s) => {
      const r = s.role ? roles.get(s.role) : undefined;
      return {
        label: s.label,
        note: s.note,
        ...(r
          ? {
              role: {
                id: r.id,
                file: r.file,
                model: r.model,
                state: r.state,
                stateLabel: LABEL[r.state],
                tone: TONE[r.state],
                ...(r.problem ? { problem: r.problem } : {}),
              },
            }
          : {}),
      };
    }),
  }));
  const n = data.editedCount;
  return {
    mechanismName: data.exposed ? 'Hardline Mechanism' : 'Adaptive Mechanism',
    roster: (roster?.rows ?? []).map((r) => ({ repo: r.repo, agent: r.agent, tag: r.source === 'yours' ? (data.exposed ? 'adopted from yours' : 'yours, integrated') : 'J.O.B.S default' })),
    rosterNote: data.exposed
      ? 'Hardline: the agents you integrated were adopted into J.O.B.S\'s agent folder and appear as new files in Diff my source edits.'
      : roster?.blanketOn
        ? 'Adaptive: the blanket is on, so only J.O.B.S and the agents you integrated are in effect. J.O.B.S: Turn off lifts it exactly.'
        : 'Adaptive: your Copilot setup is as you had it. Pick agents per repo in J.O.B.S: Agents.',
    exposed: data.exposed,
    marker: data.exposed ? composeMarker(EXPOSED_MARKER, { ...(local ? { localBuild: localBuildMarker(local.patchSha256) } : {}), live: data.live === true }) : '',
    headline: data.exposed ? 'Running from the exposed files' : 'Built-in mechanism',
    detail: data.exposed
      ? `${n === 0 ? 'No file is edited yet' : `${n} edited file${n === 1 ? '' : 's'}`}. J.O.B.S reads everything below from ${data.root ?? 'the exposed folder'}.${local || data.live ? ` This J.O.B.S is ${local ? LOCAL_BUILD_MARKER : 'LIVE: running from exposed source'}: the safety rules are compiled code, so they hold only as far as your edit keeps them. Reinstalling the shipped VSIX is the way back.` : ''}`
      : 'The contained version. These are the built-in definitions, shown read-only. Expose Mechanism makes them editable.',
    ...(data.root && data.exposed ? { root: data.root } : {}),
    modes,
    agents: data.agents.map((a) => ({ role: a.role, file: a.file, state: a.state, stateLabel: LABEL[a.state], tone: TONE[a.state] })),
    repos: data.repos.map((r) => ({
      name: r.name,
      profile: r.profile ?? 'no profile',
      agent: r.agent,
      model: r.model,
      code: r.codeDestination === 'local' ? 'local developer agent (E2)' : 'coding agent',
      local: r.codeDestination === 'local',
    })),
    reposNote: data.exposed
      ? data.repos.length === 0
        ? 'repos.json lists no repos, so the jobs.routing.repos setting routes tickets.'
        : 'From repos.json. A repo set to local goes to the local developer agent instead of the coding agent.'
      : 'Repo routing comes from the jobs.routing.repos setting. Exposing the mechanism moves it into repos.json.',
    ...(data.defaultRepo ? { defaultRepo: data.defaultRepo } : {}),
    fellBack: data.fellBack,
    approvals: deriveApprovalRows(autonomy),
    modelRoles: (models?.roles ?? []).map((r) => ({
      role: r.role,
      purpose: ROLE_PURPOSE[r.role],
      wanted: r.wanted,
      resolved: r.status === 'not-probed' ? 'not probed yet' : (r.resolvedId ?? 'none available'),
      stateLabel: r.status === 'ok' ? 'resolved' : r.status === 'fell-back' ? 'fell back' : r.status === 'missing' ? 'missing' : 'not probed',
      tone: r.status === 'fell-back' || r.status === 'missing' ? 'degraded' : r.status === 'ok' ? 'working' : 'none',
      reason: r.reason,
      requestsToday: r.requestsToday,
    })),
    summaryNote: models ? (models.summaryMaxChars === 0 ? 'Plain-language summaries are off (jobs.models.summaryMaxChars is 0).' : `Summaries send at most ${models.summaryMaxChars} characters per request, one request per poll with news.`) : '',
  };
}
