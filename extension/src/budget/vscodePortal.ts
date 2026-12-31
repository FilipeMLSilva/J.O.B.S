// The VS Code side of the budget hub: the portal settings `jobs.budget.portal.*`, the boot-stamped token in SecretStorage, the sign-in
// commands, a slow refresh, and the run ledger fed by the credit metrics. Never imported by a test (the parts are tested in portal.test.ts,
// spend.test.ts, source.test.ts and hub tests).

import * as vscode from 'vscode';
import { nodeBrowserLauncher } from '../servicenow/browserLaunch.js';
import { currentBootTime } from '../servicenow/bootStamp.js';
import { vscodeEmbeddedSignIn } from '../browser/vscodeEmbeddedBrowser.js';
import { registerSsoSibling } from '../browser/ssoSiblings.js';
import { resilience } from '../resilience/report.js';
import { tunable } from '../resilience/tunables.js';
import { PortalClient, makePortalTransport, secretPortalStore, type PortalSettings } from './portal.js';
import { PORTAL_SERVICE, portalEmbeddedLogin, portalFailureText, runPortalLogin } from './portalLogin.js';
import { runPortalDiscovery, setPortalDiscoverer } from './portalDiscovery.js';
import { BudgetHub, setBudgetHub } from './hub.js';
import { budgetPathIsPage } from './portalDiscovery.js';
import { cadenceMs, DEFAULT_FOCUSED_MINUTES, DEFAULT_UNFOCUSED_MINUTES } from '../inbox/cadence.js';
import { BudgetSourceService, type BudgetSource } from './source.js';
import { RunLedger, USD_PER_CREDIT, fileDeliveryStore, fileRunStore } from './spend.js';
import type { CreditService } from './credits.js';
import { ChatCreditsReader, sessionDataDirOf, ticketChatCredits } from './chatCredits.js';
import { chatSwitcher } from '../chats/switchVscode.js';

const LAST_PORTAL_KEY = 'jobs.budget.lastPortalRead';

export function portalSettings(): PortalSettings {
  const c = vscode.workspace.getConfiguration('jobs.budget.portal');
  // "I don't have one" (the wizard's Budget portal step) turns the portal off: it then reads as not set up, so there is no bar and no sign-in prompt.
  if (c.get<boolean>('enabled') === false) return { origin: '', budgetPath: '', tokenUrl: '', clientId: '', loginPath: '' };
  const g = (k: string): string => (c.get<string>(k) ?? '').trim();
  return { origin: g('url'), budgetPath: g('budgetPath'), tokenUrl: g('tokenUrl'), clientId: g('clientId'), loginPath: g('loginPath') };
}

/** The portal sign-in (VS Code's integrated browser, else J.O.B.S's own window; you sign in, J.O.B.S watches); the one place its ports are wired. */
function portalLoginPorts(embedded: ReturnType<typeof vscodeEmbeddedSignIn>): Parameters<typeof runPortalLogin>[0] {
  return {
    launcher: nodeBrowserLauncher,
    env: process.env,
    origin: () => portalSettings().origin,
    loginPath: () => portalSettings().loginPath || '/',
    embedded,
    trace: (line) => console.log(line),
  };
}

/** Builds the hub, registers the commands and the refresh. `credits` feeds the fallback and the run ledger. */
/**
 */
async function clearPageAsBudgetPath(): Promise<void> {
  const c = vscode.workspace.getConfiguration('jobs.budget.portal');
  const saved = c.inspect<string>('budgetPath')?.globalValue;
  if (typeof saved !== 'string' || !saved.trim()) return;
  const origin = (c.get<string>('url') ?? '').trim();
  const page = (c.get<string>('loginPath') ?? '').trim();
  const looksLikePage = budgetPathIsPage(saved, page, origin) || /[?&]tab=/.test(saved) || !/\bapi\b|budget$/i.test(saved.split('?')[0] ?? '');
  if (!looksLikePage) return;
  await c.update('budgetPath', undefined, vscode.ConfigurationTarget.Global).then(undefined, () => undefined);
  console.log(`[jobs-budget] the saved budget endpoint was a web page (${saved.split('?')[0]}), not the budget data: cleared, so the built-in endpoint is used`);
}

export function startBudgetHub(context: vscode.ExtensionContext, credits: CreditService): BudgetHub {
  void clearPageAsBudgetPath();
  const ports = portalLoginPorts(vscodeEmbeddedSignIn());
  const portalLogin = (): ReturnType<typeof runPortalLogin> => runPortalLogin(ports);
  const store = secretPortalStore(context.secrets, () => currentBootTime());
  const client = new PortalClient({
    settings: portalSettings,
    store,
    transport: makePortalTransport({
      proxySetting: () => vscode.workspace.getConfiguration('http').get<string>('proxy'),
      strictSsl: () => vscode.workspace.getConfiguration('http').get<boolean>('proxyStrictSSL'),
    }),
    // The re-sign-in opens the portal page in VS Code's integrated browser (while the SSO cookie holds it signs in with no input and the
    // tab closes by itself); without that browser's tools it opens nothing: the person runs the sign-in command. a failed one is not repeated
    // by itself at all (it was every 30 minutes, a new tab and "Allow?" each time): the cockpit offers Sign in to the developer portal instead.
    reSignIn: async () => {
      const out = await portalEmbeddedLogin(ports);
      return out?.ok ? out.tokens : undefined;
    },
    // The failure channel: the breakage report the credit cap uses, and the log. A token is never in either.
    report: (reason, message) => resilience.report({ kind: 'model_fallback', outcome: 'gave-up', attempts: 1, subject: 'budget-portal', via: 'none', stage: `portal-${reason}`, sample: message }),
    trace: (line) => console.log(line),
  });
  const source = new BudgetSourceService({
    readPortal: () => client.read(),
    own: () => {
      const s = credits.summary();
      return { usedUsd: s.usedMonth * USD_PER_CREDIT, capUsd: s.capMonth !== undefined ? s.capMonth * USD_PER_CREDIT : undefined };
    },
    logOnce: (line) => console.log(line),
    // The last real portal read survives a restart and a lapsed sign-in (the bar shows it, with its age, instead of an estimate).
    lastPortal: {
      load: () => context.globalState.get<BudgetSource>(LAST_PORTAL_KEY),
      save: (s) => void context.globalState.update(LAST_PORTAL_KEY, s),
    },
  });
  // A run's cost includes what its ticket's chats spent (VS Code's own numbers), sampled
  // on the budget refresh (budget/index.ts) and when the ticket's next run begins.
  const chatReader = new ChatCreditsReader(sessionDataDirOf(context.globalStorageUri.fsPath));
  const runs = new RunLedger({
    store: fileRunStore(context.globalStorageUri.fsPath),
    idleMs: () => tunable('budget.credit.runIdleMinutes') * 60_000,
    chatCredits: (key) => {
      const records = chatSwitcher()?.records();
      return records ? ticketChatCredits(records, key, chatReader) : undefined;
    },
  });
  const hub = new BudgetHub(runs, source, fileDeliveryStore(context.globalStorageUri.fsPath), Date.now, (at) => credits.usedMonthUpTo(at) * USD_PER_CREDIT);
  setBudgetHub(hub);
  context.subscriptions.push({ dispose: () => setBudgetHub(undefined) });
  // "Find my budget" (the wizard's Budget step and the Setup agent's budgetPage): the sign-in on the page the person gave, watching its traffic.
  // The tokens go to the same store as the sign-in command's; the report the wizard gets has none.
  setPortalDiscoverer(async (link) => {
    const { report, tokens } = await runPortalDiscovery(ports, link);
    if (tokens) await store.set(tokens);
    return report;
  });
  context.subscriptions.push({ dispose: () => setPortalDiscoverer(undefined) });
  void hub.refresh();
  // The backup timer is the feed's own cadence (jobs.inbox.focusedMinutes / unfocusedMinutes, 10 and 30 by default), not a
  // budget-only 5 minutes: the cockpit's open, focus, poll and Refresh triggers read it the rest of the time (cockpit/panel.ts budgetRefresh).
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = (): void => {
    const inbox = vscode.workspace.getConfiguration('jobs.inbox');
    const ms = cadenceMs(vscode.window.state.focused, { focusedMinutes: inbox.get<number>('focusedMinutes') ?? DEFAULT_FOCUSED_MINUTES, unfocusedMinutes: inbox.get<number>('unfocusedMinutes') ?? DEFAULT_UNFOCUSED_MINUTES });
    timer = setTimeout(() => {
      void hub.refresh();
      next();
    }, ms);
  };
  next();
  context.subscriptions.push(
    { dispose: () => timer && clearTimeout(timer) },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jobs.budget')) void hub.refresh();
    }),
    vscode.commands.registerCommand('jobs.budget.refreshPortal', () => hub.refresh()),
    vscode.commands.registerCommand('jobs.budget.portalSignOut', async () => {
      await store.clear();
      await hub.refresh();
      void vscode.window.showInformationMessage('J.O.B.S: signed out of the developer portal.');
    }),
    vscode.commands.registerCommand('jobs.budget.portalSignIn', async () => {
      const run = async (): ReturnType<typeof runPortalLogin> => {
        try {
          return await portalLogin();
        } catch (err) {
          return { ok: false, reason: 'failed', detail: err instanceof Error ? err.message : String(err) };
        }
      };
      // The integrated browser's sign-in shows its own notification (with Cancel); J.O.B.S's own window gets one here.
      const out = ports.embedded?.available()
        ? await run()
        : await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "J.O.B.S: sign in to the developer portal in J.O.B.S's browser window that opens (it closes by itself)", cancellable: false }, run);
      if (out.ok) {
        await store.set(out.tokens);
        await hub.refresh();
        void vscode.window.showInformationMessage('J.O.B.S: signed in to the developer portal. The budget now comes from it.');
      } else {
        void vscode.window.showWarningMessage(`J.O.B.S: ${portalFailureText(out)}`);
      }
    }),
  );
  // The person signed in to another service through the company SSO (ServiceNow): without a live portal sign-in, the portal is
  // signed in quietly with it; when that does not work, nothing is shown
  context.subscriptions.push(
    registerSsoSibling(PORTAL_SERVICE, async () => {
      const held = await store.get().catch(() => undefined);
      if (held && (held.refreshToken || held.expiresAt > Date.now())) return;
      const out = await portalEmbeddedLogin(ports, Date.now, { quietOnly: true });
      console.log(`[jobs-budget] quiet portal sign-in with the SSO of another service's sign-in: ${out === undefined ? 'no integrated browser' : out.ok ? 'signed in' : out.reason}`);
      if (!out?.ok) return;
      await store.set(out.tokens);
      await hub.refresh();
    }),
  );
  return hub;
}
