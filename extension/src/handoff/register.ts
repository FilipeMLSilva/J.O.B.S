// Item 12: the `vscode` side of "open a handoff in its own chat": the command `jobs.openHandoff`. Never imported by a test.
//
// Argument (all optional; with none, a pick list of the master's handoffs):
//   - a handoff id (a string, or `{ id }`);
//   - `{ role, key, goal? }` with role `reviewer | dev-writer | po-refiner | checker | docs` (or `review | dev | po | check`) and the Jira key,
//     or `PR-<number>` for a pull request without one;
//   - `{ repo, number, key? }`: a pull request to review (role reviewer; the key defaults to `PR-<number>`).
// `modelSelector` ({ vendor, id }) is only for a host whose chat picker offers no model (the lab's signed-out profile).

import * as vscode from 'vscode';
import { askPick } from '../cockpit/pageAskVscode.js';
import { liveSettings } from '../live/liveSettingsVscode.js';
import { masterSession } from '../context/register.js';
import { chatModeOf, chatTitle, HANDOFF_AGENT, openHandoffChat, type OpenOutcome, type OpenPorts } from './chat.js';
import { targetOf } from './target.js';
import { chatSwitcher, chatSwitchTarget, handoffSessionOf } from '../chats/switchVscode.js';
import { backgroundChats, backgroundDispatchOn } from '../chats/agentHostVscode.js';
import { sessionIdOf } from '../chats/agentHost.js';
import { poTools } from '../chats/poTools.js';
import { admitPrompt, notePromptSent } from '../chats/chatActivityVscode.js';
import { ticketLanes } from '../lmtools/ticketLane.js';
import { resilience } from '../resilience/report.js';
import { tunable } from '../resilience/tunables.js';
import { getBudgetHub } from '../budget/hub.js';
import { currentMode } from '../mode/statusBar.js';
import { isDevMode } from '../mode/modeChanges.js';
import { workLedger } from '../cockpit/ledgerHub.js';
import { refineDispatchEnd } from '../backlog/refineRun.js';
import { dispatchInChat, jobClaims, JOB_ROLE, KeyedQueue, SingleFlight, submitUntilSent, type JobKind, type JobRequest } from './dispatch.js';
import { prRefsOf } from './context.js';

const openPorts = (): OpenPorts => ({
  exec: (command, ...args) => Promise.resolve(vscode.commands.executeCommand(command, ...args)),
  commands: () => Promise.resolve(vscode.commands.getCommands(true)),
  clipboard: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
  toast: (message) => void vscode.window.showWarningMessage(message),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  trace: (line) => console.log(line),
});

type DispatchArg = { kind?: string; key?: string; goal?: string; repo?: string; number?: number; chat?: boolean; state?: string; show?: boolean };
type DispatchAnswer = { status?: string; how?: string; title?: string; message?: string };

/** The same job on the same item, clicked again while it is being placed (or just after): joined, never a second chat or a second send. */
const DISPATCHES = new SingleFlight<DispatchAnswer>(20_000);
/** Background chats are made one at a time per chat title (made, then linked, before the next looks for it). */
const CHAT_CREATION = new KeyedQueue();

async function deduped(arg: DispatchArg | undefined, run: () => Promise<DispatchAnswer>): Promise<DispatchAnswer> {
  const id = `${arg?.kind ?? ''}|${(arg?.key ?? '').toUpperCase()}|${arg?.repo ?? ''}#${arg?.number ?? ''}|${arg?.chat === true ? 'chat' : ''}`;
  // A dispatch is a change on its ticket: it takes its turn in the ticket's lane (behind a rewind or a push the agent is making)
  const key = (arg?.key ?? '').trim().toUpperCase();
  const { result, joined } = DISPATCHES.run(id, () => (/^[A-Z][A-Z0-9_]{1,19}-\d{1,9}$/.test(key) ? ticketLanes().serial(key, `dispatch:${arg?.kind ?? 'job'}`, run) : run()));
  const out = await result;
  if (!joined) return out;
  // the same click again: show the chat the first one placed (when it asked to be shown), nothing is sent twice
  if (arg?.show === true && out.how === 'chat' && out.title) void chatSwitcher()?.focus(out.title, { focusOnly: true, target: chatSwitchTarget() });
  return { ...out, message: out.message ? `${out.message} (already on its way: the same job was not sent again)` : 'Already on its way: the same job was not sent again.' };
}

/** `jobs.dispatchInChat {kind: review|refine|start, key, goal?, repo?, number?}`. Opens (or focuses) the item's chat and runs the job inside it. */
function registerDispatch(context: vscode.ExtensionContext): void {
  const direct = async (req: JobRequest): Promise<void> => {
    if (req.kind === 'start') {
      void Promise.resolve(vscode.commands.executeCommand('jobs.devAgent', { ticketKey: req.key, pipeline: true })).then(undefined, (err: unknown) => console.log(`[jobs-dispatch] the pipeline for ${req.key} stopped: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    if (req.kind === 'address') throw new Error('Addressing the comments runs in the Dev chat, and no chat can take it here. Open the Dev chat and ask there.');
    if (req.kind === 'checks') throw new Error('Fixing the failing pipelines runs in the Dev chat, and no chat can take it here. Open the Dev chat and ask there.');
    if (req.kind === 'conflicts') throw new Error('Resolving the merge conflicts runs in the Dev chat, and no chat can take it here. Open the Dev chat and ask there.');
    if (req.kind === 'touchup') throw new Error('Touching up a pull request runs in the Dev chat, and no chat can take it here. Open the Dev chat and ask there.');
    if (req.kind === 'tech-refine') throw new Error('The technical refinement runs in the Dev chat, and no chat can take it here. Open the Dev chat and ask there.');
    if (req.kind === 'refine') {
      await vscode.commands.executeCommand('jobs.backlog.refine', { key: req.key });
      return;
    }
    // The chat's agent did not take the review: the SAME in-depth review runs in the background (it never starts a second one).
    const bg = (await vscode.commands.executeCommand('jobs.prs.reviewInBackground', { key: req.key, ifNone: true, ...(req.goal ? { goal: req.goal } : {}), ...(req.repo ? { repo: req.repo } : {}), ...(req.number !== undefined ? { number: req.number } : {}) }).then(undefined, () => undefined)) as { status?: string } | undefined;
    if (bg?.status === 'background') return;
    const refs = prRefsOf(req.goal);
    const list = refs.length ? refs : req.repo && req.number ? [{ repo: req.repo, number: req.number }] : [];
    for (const r of list) await vscode.commands.executeCommand('jobs.prs.draftDirect', { repo: r.repo, number: r.number });
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.dispatchInChat', (arg?: DispatchArg) => deduped(arg, async () => {
      const kind = arg?.kind as JobKind | undefined;
      if ((kind !== 'review' && kind !== 'refine' && kind !== 'tech-refine' && kind !== 'start' && kind !== 'address' && kind !== 'checks' && kind !== 'touchup' && kind !== 'conflicts') || !arg?.key) return { status: 'error', message: 'jobs.dispatchInChat needs a kind (review, refine, tech-refine, start, address, checks, touchup, conflicts) and a key.' };
      if (kind === 'review' && arg.chat !== true) {
        const bg = (await vscode.commands.executeCommand('jobs.prs.reviewInBackground', { key: arg.key, ...(arg.goal ? { goal: arg.goal } : {}), ...(arg.repo ? { repo: arg.repo } : {}), ...(arg.number !== undefined ? { number: arg.number } : {}) }).then(undefined, () => undefined)) as { status?: string; message?: string } | undefined;
        if (bg?.status === 'background') return { status: 'ok', how: 'background', title: chatTitle('reviewer', arg.key), message: bg.message };
        if (bg?.status === 'error') return bg;
      }
      const req: JobRequest = { kind, key: arg.key, ...(arg.goal ? { goal: arg.goal } : {}), ...(arg.repo ? { repo: arg.repo } : {}), ...(arg.number !== undefined ? { number: arg.number } : {}), ...(kind === 'review' && arg.state ? { state: arg.state } : {}) };
      getBudgetHub()?.begin(kind === 'conflicts' ? 'checks' : kind === 'tech-refine' ? 'refine' : kind, arg.key, arg.repo); // A conflicts job costs like a pipelines fix // the run starts collecting what its model calls cost (the actuals behind the estimates)
      const session = masterSession();
      // Caveat 2: the job is typed with `chat.open`, which always lands in the Chat VIEW's current session, so the chat is switched into the view
      // whatever `jobs.chat.switchTarget` says: an item's chat opened beside the cockpit would leave the job to whatever chat the view shows.
      const target = 'chat-view' as const;
      const out = await dispatchInChat(
        {
          claims: jobClaims,
          inChat: () => !!session && vscode.workspace.getConfiguration('jobs.dispatch').get<boolean>('inChat', true),
          handoff: async (role, key, goal) => {
            const view = await session?.openThread({ role, key, ...(goal ? { goal } : {}) });
            return view && typeof view !== 'string' ? view.id : undefined;
          },
          // Only a chat now IN the Chat view may take the job (`chat.open` types into the view's session). Any other route (an editor beside, a
          // tab) is "not focused": the dispatch then opens a new chat for the job instead of typing it into whatever chat the view shows.
          // The job runs in the item's own session without opening it; the chat keeps every turn, so Open in chat shows it all
          ...(backgroundDispatchOn()
            ? {
                // One chat per title: a second job for the same chat waits for the first one's session to be linked, then joins it
                background: ({ kind, modelRole, role, title, query }) => CHAT_CREATION.run(title, async () => {
                  const sw = chatSwitcher();
                  const known = [handoffSessionOf(title), sw?.uriOf(title)].find((u) => sessionIdOf(u));
                  // an archived chat was put away by the person: the job starts a new one
                  const usable = known && (await sw?.archived(known)) !== true ? known : undefined;
                  const out = await backgroundChats(context).start({ title, query, ...(HANDOFF_AGENT[role] ? { agent: HANDOFF_AGENT[role] } : {}), ...(usable ? { existing: usable } : {}), role: modelRole, trigger: kind });
                  sw?.link(title, out.uri);
                  return { chat: out.created ? ('created' as const) : ('focused' as const) };
                }),
              }
            : {}),
          focus: async (title) => {
            const sw = chatSwitcher();
            const uri = handoffSessionOf(title);
            return sw ? (await sw.focus(title, { focusOnly: true, target, ...(uri ? { uri } : {}) })).how === 'view' : false;
          },
          // The chat J.O.B.S opens here may claim the handoff's title with its first J.O.B.S call (ChatSwitcher.capture).
          open: (r) => (chatSwitcher()?.expect(chatTitle(r.role, r.key)), openHandoffChat(openPorts(), r)),
          // sent, not only typed: an unarchived chat stays read-only for a moment and keeps the job in its input otherwise.
          submit: async (query, agent) => {
            poTools.opens({ agent });
            const open = () => Promise.resolve(vscode.commands.executeCommand('workbench.action.chat.open', { ...(agent ? { mode: agent } : {}), query, isPartialQuery: false, blockOnResponse: true }));
            const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
            if (!(await submitUntilSent(open, wait))) console.log('[jobs-dispatch] the chat did not take the job; it is in its input, press Enter to send it');
          },
          direct,
          guard: (title, query) => admitPrompt(title, query, { whileAsking: 'allow' }),
          sent: notePromptSent,
          claimMs: () => tunable('dispatch.claimMs'),
          wait: (ms) => new Promise((r) => setTimeout(r, ms)),
          now: () => Date.now(),
          report: (sample) => resilience.report({ kind: 'model_fallback', outcome: 'gave-up', attempts: 1, subject: 'dispatch-in-chat', via: 'none', stage: 'dispatch', sample }),
          trace: (line) => console.log(line),
        },
        req,
      );
      void out.watch?.catch(() => undefined);
      if (out.held) {
        if (arg.show === true) void chatSwitcher()?.focus(out.title, { focusOnly: true, target: chatSwitchTarget() });
        return { status: 'held', how: out.how, title: out.title, message: out.held };
      }
      // An "Open in chat" that had to start the job (no chat yet) shows the chat it made; a plain dispatch leaves it in the background
      if (arg.show === true && out.how === 'chat') void chatSwitcher()?.focus(out.title, { focusOnly: true, target: chatSwitchTarget() });
      return { status: 'ok', how: out.how, title: out.title, message: out.how === 'chat' ? `The ${JOB_ROLE[kind] === 'reviewer' ? 'review' : kind === 'refine' ? 'refinement' : kind === 'tech-refine' ? 'technical refinement' : 'pipeline'} runs in the chat ${out.title}.` : `Started directly (${out.title}).` };
    })),
    // ONE Refine, the mode decides. Dev: the technical
    // refinement in the Dev chat; PO: the PO refinement in the PO chat. Both in the ticket's own chat, in the background (Open in chat shows it).
    vscode.commands.registerCommand('jobs.ticket.refine', async (arg?: { key?: string; show?: boolean }) => {
      const key = typeof arg?.key === 'string' ? arg.key.trim().toUpperCase() : '';
      if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) return { status: 'error', message: 'jobs.ticket.refine needs a ticket key like ABC-123.' };
      const kind = isDevMode(currentMode()) ? 'tech-refine' : 'refine';
      // The refinement is a run of its own from here to its post.
      // Placing the job in the chat is its start, never its end: the run ends when the refinement is posted, not posted, or fails.
      const L = workLedger();
      L?.startRefine(key, kind === 'tech-refine' ? 'dev' : 'po', key, `${kind === 'tech-refine' ? 'Dev' : 'PO'} - ${key}`);
      const out = ((await vscode.commands.executeCommand('jobs.dispatchInChat', { kind, key, ...(arg?.show === true ? { show: true } : {}) })) as { status?: string; message?: string } | undefined) ?? { status: 'error', message: 'The refinement could not be dispatched.' };
      const ended = refineDispatchEnd(out);
      if (ended) L?.finishRefine(key, ended.outcome, ended.text);
      return out;
    }),
  );
}

export function registerOpenHandoff(context: vscode.ExtensionContext): void {
  registerDispatch(context);
  // The background chats are made at start-up, so the ones an earlier window served are taken back (BackgroundChats.readopt)
  if (backgroundDispatchOn()) backgroundChats(context);
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.openHandoff', async (arg?: unknown): Promise<OpenOutcome | { ok: false; error: string } | undefined> => {
      const session = masterSession();
      const known = (id: string) => session?.store.get().handoffs.find((h) => h.id === id);
      const byGoal = (goal: string) => session?.store.get().handoffs.find((h) => h.role === 'reviewer' && h.goal === goal);
      let target = targetOf(arg, known, byGoal);
      if (typeof target === 'string') {
        void vscode.window.showWarningMessage(target);
        return { ok: false, error: target };
      }
      if (!target) {
        const all = [...(session?.store.get().handoffs ?? [])].reverse();
        if (!all.length) {
          void vscode.window.showInformationMessage('No handoffs yet. Open one from a pull request (Review), a ticket card (Dev or PO), or hand work over with @jobs /handoff.');
          return undefined;
        }
        const pick = await askPick(
          'Open a handoff in its own chat',
          all.map((h) => ({ label: chatTitle(h.role, h.ticket), description: `${h.status}${h.chat ? ', has a chat' : ''}`, detail: h.report.slice(0, 160), value: h.id })),
          { placeholder: 'Pick the handoff' },
        );
        if (!pick) return undefined;
        target = targetOf(pick, known);
        if (!target || typeof target === 'string') return undefined;
      }
      // `jobs.handoff.chatMode` "agent" (default) opens the chat in a J.O.B.S agent and names the handoff by id, so the handoff must
      // exist first; "participant" is the 1.5.0 `@jobs /open` route, which creates it itself.
      const chatMode = chatModeOf(liveSettings.chatMode());
      if (chatMode === 'agent' && !target.id && HANDOFF_AGENT[target.role]) {
        const view = await session?.openThread({ role: target.role, key: target.key, ...(target.goal ? { goal: target.goal } : {}) });
        if (view && typeof view !== 'string') target = { ...target, id: view.id };
      }
      // Stage U4: never `newChat` for a title whose session is recorded (that would put a second copy in History); one creation at a time.
      const title = chatTitle(target.role, target.key);
      const open = () =>
        openHandoffChat(
          {
            exec: (command, ...args) => Promise.resolve(vscode.commands.executeCommand(command, ...args)),
            commands: () => Promise.resolve(vscode.commands.getCommands(true)),
            clipboard: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
            toast: (message) => void vscode.window.showWarningMessage(message),
            sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
            trace: (line) => console.log(line),
          },
          { ...target, chatMode },
        );
      const sw = chatSwitcher();
      if (!sw) return open();
      let created: OpenOutcome | undefined;
      const uri = handoffSessionOf(title);
      const out = await sw.focus(title, { create: async () => void (created = await open()), ...(uri ? { uri } : {}) });
      if (created) return created;
      return out.ok ? { ok: true, title, query: '', naming: 'rename', mode: chatMode } : { ok: false, error: out.message ?? 'The chat could not be opened.' };
    }),
  );
}
