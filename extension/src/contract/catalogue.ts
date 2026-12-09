// The typed catalogue. ONE entry per J.O.B.S action: every contributed command, every language-model tool, every PO registry action, every trigger
// already in code, and every slot. Each says what KIND it is, which CAPABILITY it needs, and where its HANDLER lives. Derived where it can be:
//   - PO actions, and the PO commands and tools: from the PO action registry (po/actions/actions.ts), whose `kind` decides the capability (write -> jira.write);
//   - handler locations: from `handlers.generated.json`, written by `genHandlers.ts` scanning the source (a test fails when it is stale);
//   - the rest: the one table in capabilityTable.ts, which a test compares with package.json both ways.
// `vscode`-free. The Planner (B8) is handed the whole catalogue; a run's plan declares capabilities; `resolver.ts` turns them into tools.

import { PO_ACTIONS } from '../po/actions/actions.js';
import { commandIdOf, toolNameOf } from '../po/actions/registry.js';
import type { PoActionDef } from '../po/actions/types.js';
import { COMMAND_GRANT, TOOL_GRANT, TRIGGERS, UI_COMMANDS, type Grant } from './capabilityTable.js';
import handlers from './handlers.generated.json';
import { SLOT_IDS, type Capability } from './types.js';

export type EntryKind = 'command' | 'tool' | 'po-action' | 'trigger' | 'slot';

export interface CatalogueEntry {
  /** Unique: a command id (`jobs.x`), a tool name (`jobs_x`), `po:<id>`, `trigger.<..>`, `slot:<id>`. */
  id: string;
  kind: EntryKind;
  /** The capability it needs, or 'ungranted': a door for the person that no contract can be given. */
  capability: Grant;
  /** Where the handler lives: a path relative to `extension/src`, or `reserved (<batch>)` for a tool whose handler a later batch builds. */
  handler: string;
  /** For a tool a session may be offered: its input JSON schema (the other tools get theirs from the editor's tool list). */
  inputSchema?: Record<string, unknown>;
  description?: string;
}

export interface CatalogueSources {
  poActions: readonly Pick<PoActionDef, 'id' | 'kind'>[];
  commandGrants: Readonly<Record<string, Capability>>;
  uiCommands: readonly string[];
  toolGrants: Readonly<Record<string, Grant>>;
  triggers: readonly { id: string; file: string }[];
  handlers: { commands: Readonly<Record<string, string>>; tools: Readonly<Record<string, string>> };
}

const PO_FILE = 'po/actions/actions.ts';

/** `jobs_submit` and the read-only session tools of 2.5.0 (B5 builds their handlers). `jobs_submit`'s input schema is the CONTRACT's output schema, set per session. */
export const SESSION_TOOLS: readonly CatalogueEntry[] = [
  { id: 'jobs_submit', kind: 'tool', capability: 'submit', handler: 'runner/session.ts', description: 'Finish the session with the answer (its input is the contract output).' },
  { id: 'jobs_readFile', kind: 'tool', capability: 'read.worktree', handler: 'review/reviewTools.ts', description: 'Read a file of the run worktree.', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { id: 'jobs_searchWorktree', kind: 'tool', capability: 'search.worktree', handler: 'review/reviewTools.ts', description: 'Search the run worktree.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { id: 'jobs_callgraph', kind: 'tool', capability: 'callgraph', handler: 'review/reviewTools.ts', description: 'Callers and callees of a symbol, depth-limited.', inputSchema: { type: 'object', properties: { symbol: { type: 'string' }, file: { type: 'string' } }, required: ['symbol'] } },
  { id: 'jobs_readTicket', kind: 'tool', capability: 'read.ticket', handler: 'review/reviewTools.ts', description: 'The ticket and its acceptance criteria.', inputSchema: { type: 'object', properties: {} } },
  { id: 'jobs_readResearch', kind: 'tool', capability: 'read.research', handler: 'review/reviewTools.ts', description: 'The stored research findings of the run.', inputSchema: { type: 'object', properties: {} } },
  { id: 'jobs_runChecks', kind: 'tool', capability: 'run.checks', handler: 'review/reviewTools.ts', description: "The repo's configured checks, in the run's worktree.", inputSchema: { type: 'object', properties: {} } },
  { id: 'jobs_editFile', kind: 'tool', capability: 'edit.worktree', handler: 'reserved (B8)', description: "Edit a file inside the plan's territory (writers only, never a session in 2.5.0).", inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { id: 'jobs_provisionRepo', kind: 'tool', capability: 'repo.provision', handler: 'provision/executor.ts', description: 'Create a repository from the plan (J.O.B.S runs it after the person approves; the Developer never does): private by default, teams, labels, environments, secret names, branch protection last; topics and merge options when given; likeRepo copies the readable settings of an existing repository into the fields left unset (the reference is only read).',
    inputSchema: { type: 'object', properties: { owner: { type: 'string' }, name: { type: 'string' }, visibility: { type: 'string' }, description: { type: 'string' }, teams: { type: 'array' }, labels: { type: 'array' }, environments: { type: 'array' }, secretNames: { type: 'array' }, branchProtection: { type: 'object' },
      likeRepo: { type: 'string', description: 'owner/name of an existing repository whose readable settings fill the fields this spec leaves unset (read-only)' },
      topics: { type: 'array', items: { type: 'string' }, description: 'repository topics (lowercase, dashes)' },
      mergeOptions: { type: 'object', description: 'allowSquashMerge, allowMergeCommit, allowRebaseMerge, deleteBranchOnMerge, each true or false' } }, required: ['owner', 'name'] } },
];

const poGrant = (d: Pick<PoActionDef, 'kind'>): Grant => (d.kind === 'write' ? 'jira.write' : 'ungranted');

export function buildCatalogue(src: CatalogueSources): CatalogueEntry[] {
  const out: CatalogueEntry[] = [];
  const unlocated = 'unlocated';
  for (const [id, cap] of Object.entries(src.commandGrants)) out.push({ id, kind: 'command', capability: cap, handler: src.handlers.commands[id] ?? unlocated });
  for (const id of src.uiCommands) out.push({ id, kind: 'command', capability: 'ungranted', handler: src.handlers.commands[id] ?? unlocated });
  for (const [id, cap] of Object.entries(src.toolGrants)) out.push({ id, kind: 'tool', capability: cap, handler: src.handlers.tools[id] ?? unlocated });
  for (const d of src.poActions) {
    const g = poGrant(d);
    out.push({ id: `po:${d.id}`, kind: 'po-action', capability: g, handler: PO_FILE });
    out.push({ id: commandIdOf(d.id), kind: 'command', capability: g, handler: PO_FILE });
    out.push({ id: toolNameOf(d.id), kind: 'tool', capability: g, handler: PO_FILE });
  }
  for (const t of src.triggers) out.push({ id: t.id, kind: 'trigger', capability: 'ungranted', handler: t.file });
  for (const s of SLOT_IDS) out.push({ id: `slot:${s}`, kind: 'slot', capability: 'ungranted', handler: 'contract (B5, B8)' });
  out.push(...SESSION_TOOLS);
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export const CATALOGUE: readonly CatalogueEntry[] = buildCatalogue({
  poActions: PO_ACTIONS,
  commandGrants: COMMAND_GRANT,
  uiCommands: UI_COMMANDS,
  toolGrants: TOOL_GRANT,
  triggers: TRIGGERS,
  handlers,
});

export interface CoverageGaps {
  commands: string[];
  tools: string[];
  poActions: string[];
  /** An id appearing twice. */
  duplicates: string[];
}

/** Which contributed commands and tools, and which PO actions, the catalogue does not carry. Pure: the test feeds it the real manifest and the real registry. */
export function coverageGaps(catalogue: readonly CatalogueEntry[], real: { commands: readonly string[]; tools: readonly string[]; poActionIds: readonly string[] }): CoverageGaps {
  const ids = new Map<string, number>();
  for (const e of catalogue) ids.set(`${e.kind}|${e.id}`, (ids.get(`${e.kind}|${e.id}`) ?? 0) + 1);
  const has = (kind: EntryKind, id: string): boolean => ids.has(`${kind}|${id}`);
  return {
    commands: real.commands.filter((c) => !has('command', c)).sort(),
    tools: real.tools.filter((t) => !has('tool', t)).sort(),
    poActions: real.poActionIds.filter((p) => !has('po-action', `po:${p}`)).sort(),
    duplicates: [...ids].filter(([, n]) => n > 1).map(([k]) => k).sort(),
  };
}
