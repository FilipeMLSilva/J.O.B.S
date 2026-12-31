// Production wiring for the budget view (the design notes D5): a status bar
// item showing today's counted model requests against the daily limit, the
// `J.O.B.S: Show budget` command, and a refresh when `jobs.budget.*` changes
// and on a slow timer. The one entry point extension.ts calls.

import * as vscode from 'vscode';
import { getModelServices } from '../models/register.js';
import { BudgetEngine } from './engine.js';
import type { BudgetSidecar } from './ports.js';
import { createBudgetStatusBar, vsCodeBudgetSettings, vsCodeCreditCaps, vsCodeCreditEnforce, vsCodeUserRates } from './vscodePorts.js';
import { CreditLedger, CreditService, currentCreditsSummary, describeBreach, round, setCreditService, type CreditsSummary } from './credits.js';
import { resilience } from '../resilience/report.js';
import { getBudgetHub } from './hub.js';
import { startBudgetHub } from './vscodePortal.js';
import { setStopReason } from '../control/stopReason.js';
import { notifyService } from '../notify/register.js';
import { haltChecks } from '../devagent/pipeline/checks.js';
import { registerTokenReport } from './tokenReportCommand.js';

const REFRESH_MS = 30_000;

/** Item 2: credits used and capped, today and this month. Zeros until the budget has started. Cap `undefined` means no cap. */
export function creditsSummary(): { usedToday: number; capDay: number | undefined; usedMonth: number; capMonth: number | undefined } {
  const s: CreditsSummary = currentCreditsSummary();
  return { usedToday: s.usedToday, capDay: s.capDay, usedMonth: s.usedMonth, capMonth: s.capMonth };
}

export function startBudget(context: vscode.ExtensionContext, sidecar: BudgetSidecar): BudgetEngine {
  const credits = new CreditService({
    ledger: new CreditLedger(context.globalStorageUri.fsPath),
    caps: vsCodeCreditCaps,
    enforce: vsCodeCreditEnforce,
    // Every counted call is charged to the run that is active (the actuals behind the estimates and the delivery sum).
    onRow: (row) => void getBudgetHub()?.runs.cost(row.role, row.model, row.credits, row.key),
    userRates: vsCodeUserRates,
    // Every stop writes a breakage report (sanitised, for the maintainers and the lab); no company value is in it.
    report: (breach, role) =>
      resilience.report({ kind: 'model_fallback', outcome: 'gave-up', attempts: 1, subject: `${breach.scope}-credit-cap`, via: 'none', stage: role ?? 'credit-cap', sample: describeBreach(breach) }),
    // The runaway guard and kill switch: the same latch `J.O.B.S: Stop everything` pulls.
    // The stop says why: the Resume chip carries the reason, and one notification tells it (the person did not press Stop all).
    kill: {
      stopAll: async (reason) => {
        setStopReason(`J.O.B.S stopped itself: ${reason}`);
        await sidecar.request('control/stopAll', {});
        haltChecks();
        notifyService()?.raise({ type: 'run_stopped', tone: 'needs_you', text: `J.O.B.S stopped everything: ${reason}. Raise the cap in Settings (jobs.budget.creditsPer*) or wait for the period to roll over, then press Resume.` });
      },
    },
    warn: (scope, used, limit) => void vscode.window.showWarningMessage(`J.O.B.S: ${round(used)} of ${round(limit)} Copilot credits used for the ${scope === 'run' ? 'current run' : scope === 'day' ? 'day' : 'month'}. It stops sending at the cap.`),
  });
  setCreditService(credits);
  startBudgetHub(context, credits);
  context.subscriptions.push({ dispose: () => setCreditService(undefined) });
  const engine = new BudgetEngine({
    sidecar,
    settings: vsCodeBudgetSettings,
    view: createBudgetStatusBar(context),
    storagePath: context.globalStorageUri.fsPath,
    credits,
    extraDetail: () => [getModelServices()?.usage.line() ?? 'By role today: not available'],
  });
  const refresh = (): void => {
    engine.refresh().catch(() => undefined);
    // The open runs' chats, for what they spent (a chat is re-read only when its files changed).
    try {
      getBudgetHub()?.runs.sampleChats();
    } catch {
      // never stops the budget refresh
    }
  };
  refresh();
  const timer = setInterval(refresh, REFRESH_MS);
  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('jobs.budget')) {
        refresh();
      }
    }),
    registerTokenReport(context),
    vscode.commands.registerCommand('jobs.showBudget', () => {
      engine.showBudget().catch(() => undefined);
    }),
  );
  return engine;
}

export { BudgetEngine } from './engine.js';
