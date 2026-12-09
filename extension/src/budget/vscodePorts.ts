// The real `vscode`-backed budget ports; never imported by a test.

import { budgetStatusBarOn } from './statusBarSetting.js';
import { loadedBuild, tooltipWithBuild } from '../loadedBuild.js';
import * as vscode from 'vscode';
import { budgetLimitsFrom } from '../live/budgetParams.js';
import { periodCapsFrom, runCapFrom, type RealBudget } from './creditTable.js';
import { getCreditService } from './credits.js';
import { getBudgetHub } from './hub.js';
import type { CreditCaps, UserRates } from './credits.js';
import type { BudgetLimits, BudgetSettings, BudgetSnapshot, BudgetView } from './ports.js';

export { DEFAULT_MAX_REQUESTS_PER_DAY, DEFAULT_MAX_REQUESTS_PER_RUN } from '../live/budgetParams.js';

export const vsCodeBudgetSettings: BudgetSettings = {
  read(): BudgetLimits {
    const config = vscode.workspace.getConfiguration('jobs.budget');
    return budgetLimitsFrom((key) => config.get(key));
  },
};

/** `jobs.budget.creditsPerDay|PerMonth|PerRun`, read per call. 0 means no cap. */
export function vsCodeCreditCaps(): CreditCaps {
  const config = vscode.workspace.getConfiguration('jobs.budget');
  const real = realBudget();
  const ledger = getCreditService()?.ledger;
  const periods = periodCapsFrom(
    { perDay: setByPerson(config.inspect<number | null>('creditsPerDay')), perMonth: setByPerson(config.inspect<number | null>('creditsPerMonth')) },
    real,
    { today: ledger?.used('day') ?? 0, month: ledger?.used('month') ?? 0, sinceRead: real?.fetchedAt !== undefined ? (ledger?.usedSince(real.fetchedAt) ?? 0) : 0 },
    Date.now(),
  );
  return { ...periods, perRun: runCapFrom(setByPerson(config.inspect<number | null>('creditsPerRun')), real) };
}

/** A value the person set (user, workspace or folder), not the manifest's default; null (the 2.4.3 default) counts as not set. */
function setByPerson(i: { globalValue?: number | null; workspaceValue?: number | null; workspaceFolderValue?: number | null } | undefined): number | undefined {
  const v = i?.workspaceFolderValue ?? i?.workspaceValue ?? i?.globalValue;
  return typeof v === 'number' ? v : undefined;
}

/** The real budget (the developer portal, now or the last read kept); J.O.B.S's own estimate is not real data. */
function realBudget(): RealBudget | undefined {
  const s = getBudgetHub()?.source.get();
  return s?.kind === 'portal' ? { remainingUsd: s.remaining, ...(s.fetchedAt !== undefined ? { fetchedAt: s.fetchedAt } : {}), ...(s.resetAt ? { resetAt: s.resetAt } : {}) } : undefined;
}

/** `jobs.budget.enforce` (default true), read per call. False: credits are counted and shown but no credit cap warns, refuses or stops. */
export function vsCodeCreditEnforce(): boolean {
  return vscode.workspace.getConfiguration('jobs.budget').get<boolean>('enforce', true) !== false;
}

/** `jobs.budget.rates`: the person's per-model rate overrides (USD per 1M tokens). */
export function vsCodeUserRates(): UserRates {
  const raw = vscode.workspace.getConfiguration('jobs.budget').get<unknown>('rates');
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as UserRates) : undefined;
}

export function createBudgetStatusBar(context: vscode.ExtensionContext): BudgetView {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 97);
  item.command = 'jobs.showBudget';
  const shown = (): boolean => budgetStatusBarOn(vscode.workspace.getConfiguration('jobs.statusBar').get<unknown>('budget'));
  let last: BudgetSnapshot | undefined;
  const draw = (): void => {
    const snapshot = last;
    if (!snapshot || !shown()) {
      item.hide();
      return;
    }
    {
      item.text = `$(dashboard) ${snapshot.text}`;
      item.tooltip = tooltipWithBuild(snapshot.detail, loadedBuild()?.build);
      item.backgroundColor =
        snapshot.level === 'breached'
          ? new vscode.ThemeColor('statusBarItem.errorBackground')
          : snapshot.level === 'near'
            ? new vscode.ThemeColor('statusBarItem.warningBackground')
            : undefined;
      item.show();
    }
  };
  // M-3: switching the setting takes effect at once, without a reload.
  context.subscriptions.push(
    item,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jobs.statusBar.budget')) draw();
    }),
  );
  return {
    update(snapshot: BudgetSnapshot): void {
      last = snapshot;
      draw();
    },
    showDetail(snapshot: BudgetSnapshot): void {
      void vscode.window.showInformationMessage(snapshot.detail.join(' | '));
    },
  };
}
