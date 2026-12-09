// The Scaffold Agent chat. `vscode`-free: every editor call is a port (handoff/chat.ts `OpenPorts`).
//
// "New agent" (the Agents screen, a step row, the `jobs_scaffoldAgent` tool) opens a Copilot Chat named `Scaffold Agent - <repo>` or
// `Scaffold Agent - <repo> - <action>`. The chat's agent studies the repo, drafts the agent file and writes it through the J.O.B.S tool
// `jobs_writeAgent` (the person confirms; a file is never overwritten); the person then asks for edits in the chat.
// The step's checks (agentChecks/, M5b): the prompt has the chat call `jobsCheckAgent` after the write and after every edit and relay its answer; no count is ever printed that the tool did not give.

import { openNamedChat, type OpenPorts } from '../handoff/chat.js';

/** The `mode` the Scaffold chat opens in (`workbench.action.chat.open`): VS Code's built-in Agent mode. */
export const SCAFFOLD_CHAT_MODE = 'agent';

/** The longest the drafted agent file should be (lines): agents are precise, not long (TODO-2.5.0 section 9). */
export const AGENT_LINE_BUDGET = 80;

/** `Scaffold Agent - <repo>`, or `Scaffold Agent - <repo> - <action>` when started from a step row. chats/sessionState.ts `isOpenedTitle` accepts both. */
export function scaffoldTitle(repo: string, action?: string): string {
  const act = action?.replace(/\s+/g, ' ').trim();
  return act ? `Scaffold Agent - ${repo} - ${act}` : `Scaffold Agent - ${repo}`;
}

/** The auto-submitted first message: its first line is the History title; the rest says what the chat does. */
export function scaffoldPrompt(repo: string, action?: string): string {
  const act = action?.replace(/\s+/g, ' ').trim();
  return [
    scaffoldTitle(repo, act),
    '',
    `Make a new Copilot agent for the repository ${repo}${act ? `, for the "${act}" step of J.O.B.S's pipeline` : ''}.`,
    '1. Study the repository first: its docs (README, CONTRIBUTING, docs folder), stack and build files, code patterns, tests and conventions.',
    `   Call the J.O.B.S tool jobsAgentFacts with repo "${repo}" for the facts J.O.B.S reads without a model (the stack, its evidence, the build and test commands it detected). They are a floor, not the whole picture. Never guess a command J.O.B.S does not give you: ask me.`,
    `2. Draft the agent file: front matter (name, description), then its role, its scope, a never-list and a few short examples${act ? ` for the ${act} step` : ''}. Precise, not long: under ${AGENT_LINE_BUDGET} lines.`,
    '3. Show me the draft. When I agree, write it with the J.O.B.S tool jobsWriteAgent (name and markdown). It asks me first, never overwrites a file (a free name is used if yours is taken) and opens the new file in the editor.',
    '4. After that I will ask for edits here: apply each one to the written file.',
    '',
    `Checks: right after you write the file, and again after EVERY edit you make to it, call the J.O.B.S tool jobsCheckAgent with the agent's name (its file name without .agent.md)${act ? ' and its step' : ''}. It runs the planted checks of the step on the model the step uses, and compares the result with the J.O.B.S default. It costs one model call per check, so it asks me first. Relay its answer as it is: say plainly which steps it says have no checks, and never print a count of checks it did not return. If it says it did not run, say so; do not report a result.`,
  ].join('\n');
}

export interface ScaffoldRequest {
  repo: string;
  action?: string | undefined;
  /** For a host whose chat picker has no model (the lab's signed-out profile). */
  modelSelector?: unknown;
}

export interface ScaffoldOutcome {
  ok: boolean;
  title: string;
  query: string;
  error?: string;
}

/** Opens the Scaffold Agent chat: the handoff opener's naming sequence (`openNamedChat`), then the prompt above. */
export async function openScaffoldChat(ports: OpenPorts, req: ScaffoldRequest): Promise<ScaffoldOutcome> {
  const repo = req.repo.trim();
  const title = scaffoldTitle(repo, req.action);
  const query = scaffoldPrompt(repo, req.action);
  if (!repo || /\s/.test(repo)) return { ok: false, title, query, error: 'a repo name with no spaces is needed (for example owner/name)' };
  // `agent` is the chat's `mode`: VS Code's built-in Agent mode, the only one whose chat can call the J.O.B.S tools (Ask mode has none: step 3 of the prompt would fail).
  const opened = await openNamedChat(ports, { title, query, agent: SCAFFOLD_CHAT_MODE, tag: 'jobs-scaffold', ...(req.modelSelector ? { modelSelector: req.modelSelector } : {}) });
  if (opened.ok) return { ok: true, title, query };
  ports.toast(`J.O.B.S could not open "${title}" in its own chat (${opened.error ?? 'unknown'}). Open a new chat and ask it to make the agent.`);
  ports.trace(`[jobs-scaffold] could not open "${title}": ${opened.error ?? 'unknown'}`);
  return { ok: false, title, query, ...(opened.error ? { error: opened.error } : {}) };
}

/** What the three Scaffold tools (lmtools/core.ts) need from the window; set once by roster/register.ts. */
export interface ScaffoldToolPort {
  /** Opens the chat; the answer is the text the calling agent sees. */
  open(repo: string, action?: string): Promise<string>;
  /** The deterministic repo facts (`RosterEngine.repoFacts`). */
  facts(repo: string): Promise<string>;
  /** Writes the drafted file (the person already confirmed) and opens it in the editor; the answer says where. */
  write(name: string, markdown: string): Promise<string>;
}

let port: ScaffoldToolPort | undefined;

export function setScaffoldPort(p: ScaffoldToolPort | undefined): void {
  port = p;
}

export function getScaffoldPort(): ScaffoldToolPort | undefined {
  return port;
}

/**
 * The write the `jobs_writeAgent` tool runs once the person confirmed: the engine's `writeAgentFile`, then the file opened in the editor (`open`, which never
 * throws into the tool). roster/register.ts passes the real engine and the real editor; the tests drive this same function, not a copy.
 */
export function makeScaffoldWrite(engine: { writeAgentFile(name: string, markdown: string): { name: string; file: string; requested: string } }, open: (file: string) => void): ScaffoldToolPort['write'] {
  return async (name, markdown) => {
    const wrote = engine.writeAgentFile(name, markdown);
    open(wrote.file);
    return `Wrote ${wrote.file}${wrote.name === wrote.requested ? '' : ` (the name ${wrote.requested} was taken, so ${wrote.name} was used)`} and opened it in the editor. It is the person's: edits are made in the chat.`;
  };
}
