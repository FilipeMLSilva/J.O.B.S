//

import * as vscode from 'vscode';
import { askButtons, askPerson, askPickMany } from '../cockpit/pageAskVscode.js';
import { effectiveAutoAllow, turnOnConfirmedFirst } from '../devagent/pipeline/autoAllow.js';
import { AUTO_ALLOW_ACK_KEY } from '../devagent/pipeline/host.js';
import { readPublishSettings } from '../live/settings.js';
import { noteToolTrace } from '../learn/hub.js';
import { notifyService } from '../notify/register.js';
import { cockpitVisible, onCockpitHidden } from '../cockpit/ledgerHub.js';
import { gateRegistry } from '../devagent/pipeline/gateHub.js';
import { openGateChat } from '../devagent/pipeline/gateChatVscode.js';
import { AUTONOMOUS_WARNING, AUTONOMOUS_WARNING_TITLE, clipForPopup, createApprovalPort, type ApprovalPort } from './approvals.js';
import { liveRuns } from '../devagent/pipeline/chatFollow.js';
import { choiceDecider } from '../devagent/pipeline/agentDecision.js';
import { ALL_SKIPPED, allOn, AUTONOMY_SWITCHES, effectiveSkips, migrateMaster, NONE_SKIPPED, readSkips, SKIP_LABEL, skipChange, skipSettingKey, skipsAction, type AutonomySwitch, type SkipSettings } from './perGate.js';
import { setSkipState, suspendedReason } from './state.js';
import { killGate } from '../devagent/killGate.js';

const ACK_KEY = 'jobs.autonomousAccepted';
const MIGRATED_KEY = 'jobs.autonomous.migratedToPerGate';
const ANSWER_IN_CHAT = 'Answer in chat';
let port: ApprovalPort | undefined;

const cfg = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration();

/** The seven switches as written in the settings (not yet confirmed). */
function settingSkips(): SkipSettings {
  return readSkips((key) => cfg().get(key));
}

/** The switches that count: confirmed for this "on" period (the acknowledgement). */
export function effectiveAutonomy(context: vscode.ExtensionContext): SkipSettings {
  return effectiveSkips(settingSkips(), context.globalState.get<boolean>(ACK_KEY) === true);
}

/** All seven on (autonomous mode), confirmed. */
export function effectiveAutonomous(context: vscode.ExtensionContext): boolean {
  return allOn(effectiveAutonomy(context));
}

async function writeSkips(next: SkipSettings): Promise<void> {
  const now = settingSkips();
  for (const g of AUTONOMY_SWITCHES) {
    if (now[g] !== next[g]) await cfg().update(skipSettingKey(g), next[g], vscode.ConfigurationTarget.Global);
  }
}

/** The one approval port for the editor. Same instance for the developer agent's edits, the plan, the validation, the commit and push, the PR. */
export function getApprovalPort(context: vscode.ExtensionContext): ApprovalPort {
  port ??= createApprovalPort({
    cardSteps: ['planning', 'dispute', 'self-review', 'steps-open', 'validation', 'tests', 'docs', 'commit-push', 'git-commit', 'push', 'docs-commit', 'pr', 'repo'],
    // Only while a cockpit webview is open and visible; else the popup, as before 2.4.4.
    cardVisible: cockpitVisible,
    onCardHidden: onCockpitHidden,
    // B3: a merely hidden cockpit: a Needs you toast with an Open button (the target opens the ticket's card); only a closed one raises the popup.
    onCardHiddenNotice: (n) =>
      notifyService()?.raise({ type: 'completion', item: n.key, title: n.key, text: `${n.title}: the question waits on the cockpit card.`, tone: 'needs_you', target: { command: 'jobs.cockpit.select', args: { key: n.key }, kind: 'pipeline', item: n.key } }),
    // The kill switch holds for a run already in flight: while it is engaged no question is asked (devagent/killGate.ts).
    ask: killGate(
      suspendedReason,
      (message) => void vscode.window.showWarningMessage(message),
      async (title, full, label, allowChat?: boolean): Promise<boolean | 'chat'> => {
        // a long detail (a whole plan) would push the buttons off the screen.the page gets it whole, formatted; only the native modal shows its start (pageAskVscode.askNative)
        const detail = full;
        // A pipeline question has a third choice, "Answer in chat" (the question stays pending; the Dev chat opens with it loaded).
        if (!allowChat) return (await askButtons(title, [label], { detail })) === label;
        const pick = await askButtons(title, [label, ANSWER_IN_CHAT], { detail });
        return pick === label ? true : pick === ANSWER_IN_CHAT ? 'chat' : false;
      },
    ),
    // a question with several ways to say yes (a review's verdict): one button each, J.O.B.S's proposal first.
    choose: async (title, detail, labels) => {
      const why = suspendedReason();
      if (why !== undefined) {
        void vscode.window.showWarningMessage(`J.O.B.S: ${why}, so "${title}" was not asked and nothing was changed. Run "J.O.B.S: Resume" to go on.`);
        return undefined;
      }
      // In the cockpit page when it shows; else a modal only for one or two answers, a QuickPick for more (never a row of many buttons)
      const a = await askPerson({ kind: 'choose', title, detail, options: labels });
      const i = a.ok ? labels.indexOf(a.value) : -1;
      return i < 0 ? undefined : i;
    },
    gates: gateRegistry(),
    closedIsNoAnswer: true,
    // A run its chat follows is asked in the chat (devagent/pipeline/chatFollow.ts).
    chatOwns: (key) => liveRuns().chatOwns(key),
    // "Let the agent decide development questions": the choices (which repo, start with open questions) go to the agent first.
    // It is one of the seven switches now, so it counts once confirmed (the accountable warning) like the other six.
    agentDecides: () => effectiveAutonomy(context).decisions && suspendedReason() === undefined,
    decide: async (q) => (await choiceDecider()?.(q)) ?? { kind: 'human', why: 'no model is wired in this window yet', tries: 0 },
    openChat: (gate) => openGateChat(gate),
    autonomous: () => effectiveAutonomous(context),
    // A pipeline question follows its own gate's switch, read at the moment it is asked (a mid-run toggle applies to the next question).
    autonomousFor: (action) => skipsAction(effectiveAutonomy(context), action),
    allowPushAndPr: () => effectiveAutoAllow(readPublishSettings().autoAllowSetting, context.globalState.get<boolean>(AUTO_ALLOW_ACK_KEY) === true),
    suspended: suspendedReason,
    trace: (line) => {
      console.log(line);
      noteToolTrace(line);
    },
    onAutonomous: (record) => {
      // The bell's history, marked autonomous. History only: the person is not interrupted by what they asked for.
      notifyService()?.raise({
        type: 'autonomous',
        text: `Autonomous: ${record.action}${record.subject ? ` (${record.subject})` : ''}. ${record.title}`,
        item: record.subject ?? '',
        autonomous: true,
        toast: false,
      });
    },
  });
  return port;
}

export function registerAutonomy(context: vscode.ExtensionContext): void {
  let previous: SkipSettings = { ...NONE_SKIPPED };
  const sync = (): void => {
    setSkipState(effectiveAutonomy(context));
  };
  const warn = async (gates: readonly AutonomySwitch[]): Promise<boolean> => {
    const accept = 'I am accountable: turn it on';
    const detail = `${AUTONOMOUS_WARNING}\n\nTurning on: ${gates.map((g) => SKIP_LABEL[g]).join(', ')}.`;
    return (await askButtons(AUTONOMOUS_WARNING_TITLE, [accept], { detail })) === accept;
  };
  /** Settings changed (a box ticked in Settings, a hand edit): confirm what is newly on, put back what is declined, forget the acknowledgement when all are off. */
  // One check at a time (its own write of the Validation switch fires the configuration event again; two checks against the same stale
  // `previous` would each show the warning)
  let checking: Promise<void> = Promise.resolve();
  const check = (): Promise<void> => (checking = checking.then(checkOnce, checkOnce));
  const checkOnce = async (): Promise<void> => {
    const written = settingSkips();
    const acked = context.globalState.get<boolean>(ACK_KEY) === true;
    const change = skipChange(previous, written, acked);
    if (change.clearAck && acked) await context.globalState.update(ACK_KEY, false);
    if (change.needsWarning) {
      if (await warn(change.newlyOn)) await context.globalState.update(ACK_KEY, true);
      else {
        const back = { ...written };
        for (const g of change.newlyOn) back[g] = false;
        await writeSkips(back);
      }
    }
    previous = settingSkips();
    sync();
  };
  const turnOff = async (reason?: string): Promise<void> => {
    await context.globalState.update(ACK_KEY, false);
    previous = { ...NONE_SKIPPED };
    await writeSkips({ ...NONE_SKIPPED });
    sync();
    if (reason) void vscode.window.showInformationMessage(`J.O.B.S: autonomous mode is off (${reason}).`);
  };
  /** Sets exactly `next`, asking FIRST and saving AFTER (P1): Cancel writes nothing; "I am accountable" writes the acknowledgement and the settings together. */
  const turnOn = async (next: SkipSettings): Promise<void> => {
    const change = skipChange(settingSkips(), next, context.globalState.get<boolean>(ACK_KEY) === true);
    if (change.needsWarning && !(await warn(change.newlyOn))) return;
    if (change.newlyOn.length > 0) await context.globalState.update(ACK_KEY, true);
    if (change.clearAck) await context.globalState.update(ACK_KEY, false);
    previous = next;
    await writeSkips(next);
    sync();
  };
  // The old single switch, migrated once: `jobs.autonomous: true` becomes the five pipeline switches it covered. It is only read (it is no longer a registered setting).
  const migrate = async (): Promise<void> => {
    if (context.globalState.get<boolean>(MIGRATED_KEY) === true) return;
    const old = cfg().inspect<boolean>('jobs.autonomous')?.globalValue;
    const m = migrateMaster(old, settingSkips());
    // The person confirmed the old switch on this machine already (the acknowledgement stays), so it carries over without a second warning.
    if (m.changed) {
      previous = m.next;
      await writeSkips(m.next);
    }
    await context.globalState.update(MIGRATED_KEY, true);
  };
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jobs.autonomous')) void check();
    }),
    vscode.commands.registerCommand('jobs.autonomous.off', (arg?: { reason?: string }) => turnOff(arg?.reason)),
    vscode.commands.registerCommand('jobs.autonomous.toggle', async () => {
      if (AUTONOMY_SWITCHES.some((g) => settingSkips()[g])) {
        await turnOff();
        return;
      }
      // P1: ask first, save after. Cancel writes nothing; "I am accountable" writes the acknowledgement and the seven settings together.
      await turnOnConfirmedFirst({
        confirm: () => warn(AUTONOMY_SWITCHES),
        setAcked: (value) => context.globalState.update(ACK_KEY, value),
        saveSetting: async () => {
          previous = { ...ALL_SKIPPED };
          await writeSkips({ ...ALL_SKIPPED });
        },
      });
      sync();
    }),
    // The cockpit's "Autonomous: n of 7" chip opens this: a multi-pick of the seven switches (what is ticked is skipped).
    vscode.commands.registerCommand('jobs.autonomous.configure', async () => {
      const now = settingSkips();
      // The ask takes at least one tick (none ticked is Cancel), so "none" is an entry of its own: ticked alone, every switch goes off, as an empty pick did.
      const picks = await askPickMany(
        'Autonomous: which questions does J.O.B.S skip?',
        [
          ...AUTONOMY_SWITCHES.map((g) => ({ label: SKIP_LABEL[g], description: skipSettingKey(g), picked: now[g], value: g as AutonomySwitch | 'none' })),
          { label: 'None: J.O.B.S asks every question', picked: AUTONOMY_SWITCHES.every((g) => !now[g]), value: 'none' as const },
        ],
        { placeholder: 'Ticked ones are answered without asking you (all seven = autonomous mode). Merge is never skipped.' },
      );
      if (!picks) return;
      const next = { ...NONE_SKIPPED };
      for (const p of picks) if (p !== 'none') next[p] = true;
      await turnOn(next);
    }),
  );
  void migrate().then(() => check());
}
