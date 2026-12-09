// The guided setup's handover. `vscode`-free. The wizard scans, probes Copilot, then HANDS OVER to the J.O.B.S Configuration agent in the chat
// (through the visible agent of the J.O.B.S mode, which delegates to the hidden J.O.B.S Configuration)
// named `Agentic Setup Wizard` (the M-5 chat-first idea: open-or-focus, auto-submit, a fallback that never loses the prompt). Pieces:
//   - `buildOverview`: the plain-language "what the agent will configure", built only from the scan and the proposal (no model, no raw JSON);
//   - `setupPrompt` / `fixPrompt`: the auto-submitted messages (they carry NO secret: a token is entered in VS Code's own password box);
//   - `handOver`: the first click opens + submits ONCE; a later click only focuses; a failure leaves the prompt on the clipboard.

import type { ScanFinding } from './types.js';
import type { SetupFacts, SetupProposal } from './setupProposal.js';
import { pickedValue } from './setupProposal.js';
import { confluenceFromJira } from '../confluence/wizardStep.js';
import { DEV_AGENT } from '../chats/agents.js';

export const SETUP_CHAT_TITLE = 'Agentic Setup Wizard';
/** The hidden sub-agent that runs the setup. a hidden agent cannot be a chat's mode, so the chat opens in the visible agent of the J.O.B.S
 * mode (`HandoverPorts.modeAgent`, J.O.B.S Dev by default), whose instructions hand the setup to this one. */
export const SETUP_AGENT = 'J.O.B.S Configuration';

const list = (items: string[]): string => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/** One sentence per thing the agent will do, from what the scan found. Never a token or a raw value of a secret. */
export function buildOverview(scan: readonly ScanFinding[], models: readonly string[] | undefined, proposal?: SetupProposal, facts?: SetupFacts): string[] {
  const out: string[] = [];
  const found = (id: string): ScanFinding | undefined => scan.find((f) => f.id === id);
  if (facts) {
    const n = facts.folders.length;
    out.push(n === 0 ? 'No repository is open. The agent will ask which one to set up.' : `I found ${n} repositor${n === 1 ? 'y' : 'ies'} (${list(facts.folders.map((f) => f.name))}).`);
  }
  for (const c of proposal?.checks ?? []) {
    const parts = [...c.config.lint.map((l) => l.split(/\s+/)[0] ?? l), ...c.config.tests.map((t) => t.kind)];
    if (parts.length > 0) out.push(`In ${c.repoKey}: lint and test checks (${list(parts)})${c.existing ? ', already saved, kept as they are' : ', the agent will save them'}.`);
  }
  const host = proposal ? pickedValue(proposal, 'githubHost') : undefined;
  const gh = found('gh');
  out.push(gh && !gh.ok ? 'The GitHub CLI (gh) is missing. The agent will tell you how to install it.' : host ? `GitHub host: ${host}.` : 'No GitHub host was found. The agent will ask.');
  const jira = proposal ? pickedValue(proposal, 'jiraUrl') : undefined;
  out.push(jira ? `Jira address: ${jira}.` : 'No Jira address yet. The agent will ask you for it, one question at a time.');
  // Confluence is its own item (J.O.B.S's own client; nothing to install); an empty address is proposed from the Jira one.
  const keptConfluence = found('mcp-config')?.atlassian?.confluenceUrl;
  const confluence = keptConfluence ?? (jira ? confluenceFromJira(jira) : '');
  out.push(confluence ? `Confluence address: ${confluence}${keptConfluence ? '' : ' (worked out from the Jira address; the agent asks you to confirm it)'}.` : 'No Confluence address yet. The agent will ask you for it.');
  out.push("Your Jira and Confluence access tokens are the only things you type yourself, in VS Code's own password box. They never go through the chat.");
  if (models && models.length > 0) out.push(`Copilot lists ${models.length} model${models.length === 1 ? '' : 's'}: the agent will give each role (summaries, light, development, planning) the best one it finds.`);
  out.push('The agent will ask whether you have a developer portal budget to follow. If you do not, J.O.B.S shows no budget bar.');
  out.push('The agent will ask whether you use AWS from your work here. If you do, it sets the AWS CLI profile and region J.O.B.S reads AWS with (read only; the CLI signs in, no key is asked for). If you do not, the AWS tools stay off.');
  // PO mode is set up in the same chat: the projects it follows, how refinement is marked, and the mode J.O.B.S opens in.
  out.push('The agent will ask whether you also refine or create user stories. If you do, it sets up PO mode (the Jira projects it follows and how refinement is marked) and asks which mode J.O.B.S opens in.');
  out.push('Last, the agent proposes how new Copilot Chat sessions start: Allow all (tools and terminal commands run without asking you first) or Interactive (they ask). You confirm it; J.O.B.S still checks every action with live consequences and keeps its own approvals.');
  out.push('Autonomous mode stays off. Every setting the agent changes is shown to you for approval before it is saved.');
  return out;
}

/** The message that starts the setup. The agent file holds the guideline; this carries only the scan's facts. */
export function setupPrompt(overview: readonly string[]): string {
  return `Set up J.O.B.S for me (hand it to the ${SETUP_AGENT} sub-agent). Follow your setup guideline: read the current state with jobsSetupRead first, apply each setting with jobsSetupApply, ask me only for what is missing (one question at a time), ask me for secrets only through jobsSetupSecret. ${STEP_ORDER_RULE} What the scan found:\n${overview.map((l) => `- ${l}`).join('\n')}`;
}

/** The guided wizard lists these steps inside Hand over (its sub-steps); the agent goes through them in this order, one at a time. */
export const STEP_ORDER_RULE =
  'Go through the setup steps IN THIS ORDER, one at a time: Global instructions, GitHub, Jira, Confluence, Projects (optional: the Jira board, GitHub repository and Confluence page links of each project, saved with jobsSetupProject), ServiceNow (ITSM, optional), Budget portal (optional), AWS (optional), PO mode (optional), Mode, Memory, Chat permissions, Nested sub-agents (required, never skipped). Finish a step before starting the next: when its settings are saved, check it with jobsSetupVerify and its step (for example step "jira"); the wizard marks it Done only when that check passes. For an optional step, ask first; when I decline one (or any step), record it with jobsSetupApply key "skip" and the step as value (ITSM, Budget portal and AWS are declined by turning their setting off). Setup is concluded only when every step is Done or Skipped: then run jobsSetupVerify with no step. Memory is saved with jobsSetupApply key "memory": value "defaults", or the choices I make (recordFiles, recordGit, recordTerminal, recordChat, neverRecordGlobs, pauseHotkey).';

/**
 *the setup message once some steps are done. Only the steps left (pending or needing the person),
 * in the wizard's order, each with why; the steps already Done or Skipped are named so the agent leaves them alone. Nothing left: the agent
 * re-checks everything with jobsSetupVerify and reports.
 */
export function remainingPrompt(left: readonly { id: string; title: string; state: string; reason: string }[], settled: readonly { title: string; state: string }[]): string {
  const done = settled.length ? `\nAlready settled, leave them as they are: ${settled.map((s) => `${s.title} (${s.state})`).join(', ')}.` : '';
  if (left.length === 0) {
    return `Check my J.O.B.S setup again (hand it to the ${SETUP_AGENT} sub-agent): every step shows Done or Skipped.${done}\nRun jobsSetupVerify with no step and tell me what passes and what does not; for anything that fails, take me through that step, one question at a time.`;
  }
  const rows = left.map((s, n) => `${n + 1}. ${s.title} (step "${s.id}"): ${s.state === 'needs' ? 'needs me' : s.state}${s.reason ? `, ${s.reason}` : ''}`).join('\n');
  return `Continue my J.O.B.S setup (hand it to the ${SETUP_AGENT} sub-agent). Read the current state with jobsSetupRead first, then go through ONLY these steps, in this order, one at a time:\n${rows}${done}\nFor each: ask me only for what is missing (one question at a time; secrets only through jobsSetupSecret), apply with jobsSetupApply, then check it with jobsSetupVerify and its step. For an optional step I decline, record a skip (jobsSetupApply key "skip", the step as value); Nested sub-agents is required and never skipped. When none is left, run jobsSetupVerify with no step.`;
}

/** One guided step sent into the Setup chat (its row's "Do it in chat" / "Fix in chat"). */
export function stepPrompt(step: { id: string; title: string; state: string; reason: string }): string {
  const now = step.state === 'needs' ? 'needs me' : step.state;
  return `Go through only this setup step now: ${step.title} (step "${step.id}"). The wizard shows it as ${now}${step.reason ? `: ${step.reason}` : '.'}\nAsk me for anything missing, one question at a time; ${step.id === 'subagents' ? 'it is required, so it cannot be skipped' : `if I decline it, record a skip (jobsSetupApply key "skip", value "${step.id}")`}. Then check it with jobsSetupVerify with step "${step.id}".`;
}

export function fixPrompt(item: { label: string; detail: string }): string {
  return `This setup check failed: ${item.label}. ${item.detail}\nFix only this item with your setup tools, ask me for anything missing, then run jobsSetupVerify again.`;
}

export interface HandoverPorts {
  /** Brings the open setup chat to the front. False when there is none. */
  focus(title: string): Promise<boolean>;
  /** Sends a message into the chat in focus. */
  submit(query: string, agent: string): Promise<void>;
  /** The visible agent of the current J.O.B.S mode, the chat's mode (J.O.B.S Dev when absent). */
  modeAgent?(): string;
  /** Creates the chat named `title` in `agent`, `query` as its auto-submitted opener. */
  open(title: string, agent: string, query: string): Promise<{ ok: boolean; error?: string }>;
  /** The prompt on the clipboard plus a toast, when the chat cannot be opened. */
  fallback(query: string, reason: string): Promise<void>;
  trace(line: string): void;
}

export type HandoverOutcome = { how: 'opened' | 'focused' | 'sent' | 'fallback'; title: string; error?: string };

/**
 * `resend` false (the setup button): a chat that is already open is only focused, the prompt is not sent twice.
 * `resend` true (Fix in chat): the item's message goes into the open chat.
 */
export async function handOver(ports: HandoverPorts, query: string, resend: boolean): Promise<HandoverOutcome> {
  const title = SETUP_CHAT_TITLE;
  const agent = ports.modeAgent?.() ?? DEV_AGENT;
  try {
    if (await ports.focus(title)) {
      if (resend) {
        await ports.submit(query, agent);
        ports.trace(`[jobs-setup] sent into the open ${title} chat`);
        return { how: 'sent', title };
      }
      ports.trace(`[jobs-setup] focused the open ${title} chat`);
      return { how: 'focused', title };
    }
    const out = await ports.open(title, agent, query);
    if (out.ok) {
      ports.trace(`[jobs-setup] opened ${title}`);
      return { how: 'opened', title };
    }
    await ports.fallback(query, out.error ?? 'unknown');
    return { how: 'fallback', title, error: out.error ?? 'unknown' };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await ports.fallback(query, reason).catch(() => undefined);
    return { how: 'fallback', title, error: reason };
  }
}
