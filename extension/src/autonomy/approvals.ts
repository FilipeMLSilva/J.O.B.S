// THE APPROVAL PORT (Stage H1). Every human-in-the-loop question J.O.B.S would ask goes through here, and this is the
// only place where it is decided whether to ask. Autonomous mode (`jobs.autonomous`) is decided here and nowhere else:
// no feature checks the setting itself. Guards are not approvals and are not in here: the secret scan, sensitive
// tickets, the Dev/PO mode lock, protected branches, hooks, the budget and context cap, the kill switch and never
// force-pushing all run outside this port and stay in force whatever it answers. Merging is not an action this port
// knows: a request for it is refused, always (the only merge is the person's own click on Merge: cockpit/mergeControl.ts, which never passes through here).
//
// STABLE API (H2 and later parts: use exactly this)
//
//   const port = createApprovalPort({
//     ask,                // (title, detail, label) => Promise<boolean>   the real question: editor modal, headless terminal
//     autonomous,         // () => boolean     jobs.autonomous, confirmed. The ONE place it is read for a decision
//     allowPushAndPr,     // () => boolean     jobs.dev.allowPushAndPrWithoutAsking, confirmed; covers 'push', 'pr' and 'docs-commit' only
//     suspended,          // () => string | undefined   optional; a reason (kill switch engaged) => autonomous is off
//     trace,              // (line) => void    optional; one line per non-asked decision
//     onAutonomous,       // (record) => void  optional; the bell's history ("autonomous") and submission.md read these
//   });
//
//   await port.request({ action, title, detail, label, guard?, subject? })  ->  { approved, how }
//        action   one of ApprovalAction. Anything else (merge included) is refused.
//        guard    set when a guard condition is on this very question (for example "probable secrets in the diff"):
//                 autonomous mode and the allow-all setting never answer it; the person is asked.
//        subject  the ticket key or `repo#number` the action is about, for the record.
//        how      'asked' (a person answered) | 'autonomous' | 'auto-allowed by setting' | 'refused'
//   port.ui(inner)            wraps a DevAgentUi-like object: its `confirm(title, detail, label, meta)` goes through request()
//   port.decisions()          every autonomous decision so far, oldest first (what submission.md and the bell list)
//   port.autonomousOn()       the current answer, for display only (the AUTONOMOUS line in submission.md)
//
// To call it from the Jira transition code, the PR post, the ad-hoc ticket match or the PO hand-off: build the request
// with the right `action` and let the answer decide. Do not read `jobs.autonomous` yourself.

import type { GateAnswer, GateAsk, GateRegistry, PendingGate } from '../devagent/pipeline/gates.js';
import type { AgentDecision, ChoiceQuestion } from '../devagent/pipeline/agentDecision.js';

/** The human-in-the-loop steps J.O.B.S has. Each is one question; autonomous mode answers all of them but never a merge. */
export const APPROVAL_ACTIONS = [
  'edit', // apply the developer agent's edits to the working tree
  'plan-approve', // Stage M: approve the written plan (Planning). Skippable by `jobs.autonomous.skip.planning`.
  'validate', // Validation: the acceptance criteria checklist after Checks. Skippable by `jobs.autonomous.skip.validation` (no suite lock any more; the criteria J.O.B.S could not verify are weighed, weighUnverified, and a person is asked when it cannot tell: fail-closed).
  'git-commit',
  'clear-checkout', // Stage W: after a promotion, clear the moved changes from the person's own folder. Always asked: it carries a guard no mode answers.
  'docs-commit', // R9: the quote and the commit of docs regenerated for the touched files, right before the pull request
  'push',
  'pr', // open a pull request
  'review-post', // post a PR review, or a Re-check
  'jira-assign',
  'jira-transition',
  'jira-write', // any other approved Jira write (worklog, comment)
  'ticket-match', // the ad-hoc promotion's "use ABC-123?"
  'po-handoff', // the single PO-mode write (creating a ticket) from Dev
  'choose-repo', // C1: which checkout(s) a ticket changes, when the evidence ties. A choice, not an approval: no mode answers it.
  'tests-env', // The tests could not run (no simulator, device or tool). Always asked: no mode answers it (approving would only retry).
  'dispute', // B6: a review finding RLCD and the Planner could not settle. Always asked: it is the person's tie-break, and it teaches RLCD.
  'steps-open', // The run is about to enter a step while an earlier one is still open (failed or sent back, never closed). Always asked: every step behind is green first.
  'review-open', // Self-Review left findings open after its rounds: accept them, send them back, or stop. Always asked: the step goes green only on the person's word.
  'own-question', // A question the person put in their flow "Develop a ticket". Always asked: it is there to be answered by them.
  'start-with-ambiguities', // Start development on a ticket whose refinement still has open ambiguities: yes = Start anyway, no = Resolve first
] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

/** What `jobs.dev.allowPushAndPrWithoutAsking` covers. Autonomous mode covers every action. */
const ALLOW_ALL_COVERS: ReadonlySet<string> = new Set(['push', 'pr', 'docs-commit']);

export interface ApprovalRequest {
  action: ApprovalAction;
  title: string;
  detail: string;
  label: string;
  guard?: string;
  subject?: string;
  /** This question is a pipeline GATE (one per step across all repos): it can be answered in chat, and it stays pending until answered. */
  gate?: GateAsk;
  /**
   * more than one way to say yes (a review's verdict: Approve, Request changes). The first is J.O.B.S's proposal: autonomous mode
   * (and an allow-all) answer with it; the person picks any of them, or none. `label` is then unused.
   */
  choices?: readonly { label: string; value: string }[];
}

/** The fourth argument of `DevAgentUi.confirm`: which step the question is, and any guard on it. */
export interface ApprovalMeta {
  action: ApprovalAction;
  guard?: string;
  subject?: string;
  gate?: GateAsk;
}

/** A question nobody answered (a popup closed with Esc, or not asked while Stop all is on): not a decline, so the row stays Needs you. */
export const WAITING = 'Waiting for your answer:';

/** A decline nobody gave (a popup closed, or not asked because Stop all is on). */
export function closedUnanswered(a: GateAnswer): boolean {
  return a.action === 'decline' && (a as { dismissed?: boolean }).dismissed === true;
}

/** How a stop at the push or the pull request starts: a closed question is still waiting, only a real No is a decline. */
export function saidNo(a: GateAnswer, what: string): string {
  return closedUnanswered(a) ? `${WAITING} the ${what} question was closed.` : `You declined the ${what}.`;
}
const UNANSWERED = { action: 'decline', dismissed: true } as GateAnswer;

export type ApprovalHow = 'asked' | 'autonomous' | 'auto-allowed by setting' | 'refused';

export interface ApprovalDecision {
  approved: boolean;
  how: ApprovalHow;
  /** The answer when the person gave more than Yes / No (a subset, a revision) or answered in chat. Absent: approved or declined as `approved` says. */
  answer?: GateAnswer;
  /** the choice approved (`ApprovalRequest.choices`): the one picked, or the first when nobody was asked. */
  choice?: string;
}

/** One autonomous decision, as it is written to the trace, `submission.md` and the bell. */
export interface AutonomousRecord {
  at: string;
  action: ApprovalAction;
  title: string;
  subject?: string;
}

export interface ApprovalPortDeps {
  /** The gate steps a cockpit card answers on its own, never as a popup (the editor: the plan). Absent (headless, a terminal): none. */
  cardSteps?: readonly string[];
  /** Is a cockpit webview open and visible right now? The card path applies only then; otherwise the question is a popup, so it never waits with nothing on screen. Absent: the card is taken to be there. */
  cardVisible?(): boolean;
  /** The cockpit closed or hid. A question waiting on the card is then raised as a popup. Returns the unsubscribe. Absent: never. */
  onCardHidden?(listener: (reason?: 'hidden' | 'closed') => void): () => void;
  /** B3: the cockpit is merely HIDDEN (still open) while a plan question waits on its card: raise a Needs you toast with an Open button; the question keeps waiting. Absent: nothing. */
  onCardHiddenNotice?(notice: { key: string; title: string; gateId: string }): void;
  /** The real question. With `allowChat` the popup has a third choice, "Answer in chat", and returns 'chat' for it. */
  ask(title: string, detail: string, label: string, allowChat?: boolean): Promise<boolean | 'chat'>;
  /**
   * the run of this ticket is followed by its chat (it was started there, or a chat tool is waiting on it): its gate questions are
   * answered in the chat (or on the cockpit's Needs-you card), never as a popup. Absent: every gate question is a popup, as before.
   */
  chatOwns?(key: string): boolean;
  /**
   * `jobs.autonomous.skip.decisions` ("Let the agent decide development questions") is on, and the kill switch is off. Then a
   * CHOICE (`CHOICE_ACTIONS`) is decided by the agent first (`decide`, up to 3 tries); what it cannot decide is asked as before.
   */
  agentDecides?(): boolean;
  decide?(q: ChoiceQuestion): Promise<AgentDecision>;
  /** a question with several ways to say yes: the index of the button picked, undefined when none. Absent: `ask` with the first. */
  choose?(title: string, detail: string, labels: readonly string[]): Promise<number | undefined>;
  /** The pending gates of the window. Absent: no gate is registered and nothing can be answered in chat. */
  gates?: GateRegistry;
  /** The editor's popup has no "No" button: closing it (Esc) is not an answer, and the run says it is waiting for one. A terminal's "no" is one. */
  closedIsNoAnswer?: boolean;
  /** Stage Q: "Answer in chat" was chosen: open or switch to the item's chat with this question loaded. */
  openChat?(gate: PendingGate): void | Promise<void>;
  autonomous(): boolean;
  /** Autonomy per gate. When given, a pipeline question is answered by its own gate's setting (`perGate.ts` `skipsAction`) and `autonomous`
   * only drives the display; absent: `autonomous()` answers every action, as before. The kill switch still turns every one of them off. */
  autonomousFor?(action: ApprovalAction): boolean;
  allowPushAndPr(): boolean;
  suspended?(): string | undefined;
  trace?(line: string): void;
  onAutonomous?(record: AutonomousRecord): void;
  now?(): Date;
}

/** What `ApprovalPort.ui` wraps: anything with the editor's / terminal's confirm. */
export interface ConfirmUi {
  confirm(title: string, detail: string, label: string, meta?: ApprovalMeta): Promise<boolean>;
  /** A gate question; the answer can be more than Yes / No. Added by `ApprovalPort.ui`. */
  confirmGate?(title: string, detail: string, label: string, meta: ApprovalMeta): Promise<GateAnswer>;
}

export interface ApprovalPort {
  request(req: ApprovalRequest): Promise<ApprovalDecision>;
  ui<U extends ConfirmUi>(inner: U): U & { confirmGate: NonNullable<ConfirmUi['confirmGate']> };
  decisions(): readonly AutonomousRecord[];
  autonomousOn(): boolean;
  /** Would this action be answered without asking now? For a screen that says so beforehand; the answer itself is `request`'s. */
  covers(action: ApprovalAction): boolean;
}

export const AUTONOMOUS_SETTING = 'jobs.autonomous';

/** the most a popup's detail shows. A modal sized by a long text (a whole plan) pushes its buttons off the screen. */
export const POPUP_DETAIL_CHARS = 1_200;

/** A popup's detail, cut at a line or a word near `max`, with where the rest is. Short text is unchanged. */
export function clipForPopup(detail: string, max = POPUP_DETAIL_CHARS): string {
  if (detail.length <= max) return detail;
  const cut = detail.slice(0, max);
  const at = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf(' '));
  const keep = at > max * 0.6 ? at : max;
  return `${cut.slice(0, keep).trimEnd()}\n\n[... ${detail.length - keep} more characters: the full text is in the item's chat (Answer in chat) and in the cockpit.]`;
}

/** the questions that are a CHOICE between named options, which the agent may decide (not the pipeline's approvals). */
export const CHOICE_ACTIONS: ReadonlySet<ApprovalAction> = new Set<ApprovalAction>(['choose-repo', 'start-with-ambiguities']);

export const START_ANYWAY = 'Start anyway';
export const RESOLVE_FIRST = 'Resolve first';

/** A choice question as the agent reads it: the repository question's candidates with their evidence, or the two ways to start. */
export function choiceOf(req: ApprovalRequest): ChoiceQuestion | undefined {
  const key = req.subject ?? '';
  const question = `${req.title.replace(/^J\.O\.B\.S:\s*/, '')}\n${req.detail}`.slice(0, 4000);
  if (req.action === 'choose-repo' && req.gate?.repos.length) {
    return { key, question, many: true, options: req.gate.repos.map((r) => ({ name: r.repo, evidence: r.files })) };
  }
  if (req.action === 'start-with-ambiguities') {
    return {
      key,
      question,
      many: false,
      options: [
        { name: START_ANYWAY, evidence: ['builds on the story as written; the open questions above stay open'] },
        { name: RESOLVE_FIRST, evidence: ['stops here so the open questions above can be answered first'] },
      ],
    };
  }
  return undefined;
}

export function createApprovalPort(deps: ApprovalPortDeps): ApprovalPort {
  const records: AutonomousRecord[] = [];
  const on = (): boolean => deps.autonomous() && deps.suspended?.() === undefined;
  const onFor = (action: ApprovalAction): boolean => (deps.autonomousFor ? deps.autonomousFor(action) : deps.autonomous()) && deps.suspended?.() === undefined;

  const request = async (req: ApprovalRequest): Promise<ApprovalDecision> => {
    const known = (APPROVAL_ACTIONS as readonly string[]).includes(req.action);
    if (!known || /merge/i.test(req.action)) {
      deps.trace?.(`[jobs-autonomous] ${req.action} refused: a merge is never approved here (only the person's own click on Merge merges), and an unknown step is never approved`);
      return { approved: false, how: 'refused' };
    }
    // A guard on this very question: nobody answers it for the person.a pipeline question with a guard is still a gate, asked on the card and in the chat like the others.
    if (req.guard) return req.choices?.length && !req.gate ? askChoice(req) : req.gate ? askPerson(req) : { approved: (await deps.ask(req.title, req.detail, req.label)) === true, how: 'asked' };
    const first = req.choices?.[0] ? { choice: req.choices[0].value } : {};
    // a choice the person let the agent decide (jobs.autonomous.skip.decisions): the agent picks from the evidence, up to 3
    // tries. What it cannot decide is the person's: asked, whatever the other autonomy switches say.
    if (CHOICE_ACTIONS.has(req.action) && deps.agentDecides?.() && deps.decide && deps.suspended?.() === undefined) {
      const q = choiceOf(req);
      const d = q ? await deps.decide(q).catch((): AgentDecision => ({ kind: 'human', why: 'the agent could not be asked', tries: 0 })) : undefined;
      if (d?.kind === 'pick') {
        const record: AutonomousRecord = { at: (deps.now?.() ?? new Date()).toISOString(), action: req.action, title: `${req.title} (the agent picked ${d.picks.join(', ')}: ${d.why})`, ...(req.subject ? { subject: req.subject } : {}) };
        records.push(record);
        deps.trace?.(`[jobs-autonomous] ${req.action} decided by the agent (jobs.autonomous.skip.decisions)${req.subject ? ` ${req.subject}` : ''}: ${d.picks.join(', ')} - ${d.why}`);
        deps.onAutonomous?.(record);
        if (req.action === 'choose-repo') return { approved: true, how: 'autonomous', answer: { action: 'approve-subset', repos: d.picks } };
        return { approved: d.picks[0] === START_ANYWAY, how: 'autonomous' };
      }
      if (d) deps.trace?.(`[jobs-autonomous] ${req.action}${req.subject ? ` ${req.subject}` : ''}: the agent left it to the person after ${d.tries} tr${d.tries === 1 ? 'y' : 'ies'} (${d.why}); asking`);
      return askPerson(req);
    }
    // A choice between repositories is never made for the person (autonomous mode included); it is still a gate, so the chat can answer it.
    if (req.action === 'choose-repo' || req.action === 'tests-env' || req.action === 'dispute' || req.action === 'review-open' || req.action === 'steps-open' || req.action === 'own-question') return askPerson(req);
    if (onFor(req.action)) {
      const record: AutonomousRecord = { at: (deps.now?.() ?? new Date()).toISOString(), action: req.action, title: req.title, ...(req.subject ? { subject: req.subject } : {}) };
      records.push(record);
      deps.trace?.(`[jobs-autonomous] ${req.action} autonomous (${deps.autonomousFor ? 'jobs.autonomous.skip' : AUTONOMOUS_SETTING})${req.subject ? ` ${req.subject}` : ''}: ${req.title}`);
      deps.onAutonomous?.(record);
      return { approved: true, how: 'autonomous', ...first };
    }
    if (ALLOW_ALL_COVERS.has(req.action) && deps.allowPushAndPr()) {
      deps.trace?.(`[jobs-devagent] pipeline ${req.action === 'pr' ? 'pull request' : req.action === 'docs-commit' ? 'docs commit' : 'push'} auto-allowed by setting (jobs.dev.allowPushAndPrWithoutAsking)`);
      return { approved: true, how: 'auto-allowed by setting', ...first };
    }
    return req.choices?.length && !req.gate ? askChoice(req) : askPerson(req);
  };

  /** the person picks one of the choices (J.O.B.S's proposal first), or none. */
  const askChoice = async (req: ApprovalRequest): Promise<ApprovalDecision> => {
    const choices = req.choices ?? [];
    if (!deps.choose) {
      const yes = (await deps.ask(req.title, req.detail, choices[0]?.label ?? req.label)) === true;
      return { approved: yes, how: 'asked', ...(yes && choices[0] ? { choice: choices[0].value } : {}) };
    }
    const i = await deps.choose(req.title, req.detail, choices.map((c) => c.label));
    const picked = i === undefined ? undefined : choices[i];
    return { approved: picked !== undefined, how: 'asked', ...(picked ? { choice: picked.value } : {}) };
  };

  /** The person is asked. A gate question (Stage Q) is registered first, so the popup and the chat can both answer it: the first answer wins. */
  const askPerson = async (req: ApprovalRequest): Promise<ApprovalDecision> => {
    const gates = deps.gates;
    if (!req.gate || !gates || deps.suspended?.() !== undefined) {
      const approved = (await deps.ask(req.title, req.detail, req.label)) === true;
      return { approved, how: 'asked', ...(!approved && req.gate && deps.suspended?.() !== undefined ? { answer: UNANSWERED } : {}) };
    }
    const opened = gates.register({ ...req.gate, key: req.subject ?? '', title: req.title, message: req.detail });
    const gateId = opened.gate.gateId;
    const cardOnly = deps.cardSteps?.includes(req.gate.step) === true && (deps.cardVisible ? deps.cardVisible() : true);
    if (cardOnly || (req.subject && deps.chatOwns?.(req.subject))) {
      // the chat shows this question in full and answers it (jobsAnswerGate); so does the cockpit's card. No popup.
      deps.trace?.(`[jobs-gates] ${opened.gate.key} ${opened.gate.step} ${gateId} is asked ${cardOnly ? 'on the cockpit card' : 'in its chat'} (no popup)`);
      // A question on the card must not wait with nothing on screen: when the cockpit closes or hides, it becomes the popup.
      let off: (() => void) | undefined;
      // B3: a HIDDEN cockpit (still open) gets a Needs you toast and the question keeps waiting; only a CLOSED or disposed one (or no reason) raises the popup.
      const hidden =
        cardOnly && !(req.subject && deps.chatOwns?.(req.subject)) && deps.onCardHidden
          ? new Promise<'closed'>((res) => {
              off = deps.onCardHidden?.((reason) => {
                if (reason === 'hidden') {
                  try {
                    deps.onCardHiddenNotice?.({ key: opened.gate.key, title: req.title, gateId });
                  } catch {
                    // A toast is a view: it never stops the question.
                  }
                  return;
                }
                res('closed');
              });
            })
          : undefined;
      const first = hidden ? await Promise.race([opened.answer.then((a) => ({ a })), hidden.then(() => undefined)]) : { a: await opened.answer };
      off?.();
      if (first) {
        const answer = first.a;
        const approved = answer.action === 'approve' || answer.action === 'approve-subset';
        return { approved, how: 'asked', ...(answer.action === 'approve' || (answer.action === 'decline' && !answer.byPerson) ? {} : { answer }) };
      }
      deps.trace?.(`[jobs-gates] ${opened.gate.key} ${opened.gate.step} ${gateId}: the cockpit closed while the question waited, so it is asked as a popup`);
    }

    const popup = deps.ask(req.title, req.detail, req.label, true).then(
      (v) => ({ from: 'popup' as const, v }),
      () => ({ from: 'popup' as const, v: false as boolean | 'chat' }),
    );
    const first = await Promise.race([popup, opened.answer.then((a) => ({ from: 'chat' as const, a }))]);
    let answer: GateAnswer;
    let closed = false;
    if (first.from === 'chat') answer = first.a;
    else if (first.v === 'chat') {
      // "Answer in chat": the gate stays pending (the row stays Needs you) until the chat, or the run's end, answers it.
      try {
        await deps.openChat?.(opened.gate);
      } catch (err) {
        deps.trace?.(`[jobs-gates] could not open the chat for ${gateId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      deps.trace?.(`[jobs-gates] ${opened.gate.key} ${opened.gate.step} ${gateId} is waiting for an answer in chat`);
      answer = await opened.answer;
    } else {
      const res = gates.answer(req.gate.runId, gateId, first.v === true ? { action: 'approve' } : { action: 'decline' }, 'the popup');
      // The chat may have answered between the popup closing and now: that answer stands.
      answer = res.ok ? res.answer : await opened.answer;
      closed = res.ok && first.v !== true && (deps.closedIsNoAnswer === true || deps.suspended?.() !== undefined);
    }
    if (closed) return { approved: false, how: 'asked', answer: UNANSWERED };
    const approved = answer.action === 'approve' || answer.action === 'approve-subset';
    return { approved, how: 'asked', ...(answer.action === 'approve' || (answer.action === 'decline' && !answer.byPerson) ? {} : { answer }) };
  };

  return {
    request,
    ui: (inner) => {
      const wrapped = Object.create(inner) as typeof inner;
      wrapped.confirm = async (title, detail, label, meta) => {
        if (!meta) return inner.confirm(title, detail, label);
        return (await request({ action: meta.action, title, detail, label, ...(meta.guard ? { guard: meta.guard } : {}), ...(meta.subject ? { subject: meta.subject } : {}), ...(meta.gate ? { gate: meta.gate } : {}) })).approved;
      };
      wrapped.confirmGate = async (title, detail, label, meta) => {
        const d = await request({ action: meta.action, title, detail, label, ...(meta.guard ? { guard: meta.guard } : {}), ...(meta.subject ? { subject: meta.subject } : {}), ...(meta.gate ? { gate: meta.gate } : {}) });
        // An approve that was nobody's click says so (`auto`), so the session can log "Planning auto-approved (autonomous)".
        return d.answer ?? (d.approved ? { action: 'approve', ...(d.how === 'autonomous' || d.how === 'auto-allowed by setting' ? { auto: d.how } : {}) } : { action: 'decline' });
      };
      return wrapped as typeof inner & { confirmGate: NonNullable<ConfirmUi['confirmGate']> };
    },
    decisions: () => records,
    autonomousOn: on,
    covers: onFor,
  };
}

/** The modal warning shown before `jobs.autonomous` takes effect (VS Code) and printed once per run (headless). */
export const AUTONOMOUS_WARNING_TITLE = 'Turn on autonomous mode?';
export const AUTONOMOUS_WARNING =
  `With ${AUTONOMOUS_SETTING} on, J.O.B.S will not ask before it applies edits, commits, pushes, opens a pull request, posts a review, or makes the Jira writes it is allowed to make. ` +
  'You are accountable for everything it does under your name, and nobody is watching each step. ' +
  'It never merges: only your own click on the Merge button does. Every guard still holds: the secret scan, sensitive tickets, the Dev and PO mode lock, protected branches, repository hooks, the budget and context cap, the kill switch, and never force-pushing. ' +
  'Every autonomous action is written to the trace, to submission.md and to the notification history, marked autonomous. ' +
  'The status bar shows AUTONOMOUS while it is on, with one click to turn it off.';
