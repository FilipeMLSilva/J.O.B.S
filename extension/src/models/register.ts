// In the editor: the `vscode` side of the model roles. Builds the one routed model provider the sidecar bridge uses,
// reads `jobs.models.*`, asks the question when a development model is missing, and fills in the status the rest of J.O.B.S
// reads (`status.ts`). Never imported by a test: the logic is routing.ts and the files beside it.

import * as vscode from 'vscode';
import { selectConcreteModel } from '../modelSelection.js';
import { RoutedLmProvider, type DevelopmentChoice, type LmModelHandle, type LmPort, type RoleSettings } from './routing.js';
import { DEFAULT_MODELS, DEFAULT_SUMMARY_MAX_CHARS, MODEL_ROLES, ProbeBook, type ModelRole, type RoleProbe } from './roles.js';
import { modelsStatus, setModelsStatusProvider, statusFromProbes, describeModelsStatus } from './status.js';
import { resilience } from '../resilience/report.js';
import { UsageLog } from './usage.js';
import { refreshModels } from './liveModels.js';
import { contributeReload } from '../live/reloadVscode.js';
import { aiTurn } from '../pace/ai.js';
import { creditHook } from '../budget/credits.js';
import { askButtons, askNote } from '../cockpit/pageAskVscode.js';

export interface ModelServices {
  provider: RoutedLmProvider;
  book: ProbeBook;
  usage: UsageLog;
  /** `jobs.models.summaryMaxChars`, read per call. 0 turns the summaries off. */
  summaryMaxChars(): number;
  /** Probe every role now and refresh the status. */
  probe(): Promise<RoleProbe[]>;
}

let services: ModelServices | undefined;

class VsCodeLm implements LmPort {
  async list(): Promise<LmModelHandle[]> {
    const models = await vscode.lm.selectChatModels({ vendor: 'copilot' });
    return models.map((m) => handleOf(m));
  }
  async pick(): Promise<LmModelHandle | undefined> {
    const picked = (await selectConcreteModel())?.model;
    return picked ? handleOf(picked) : undefined;
  }
}

function handleOf(m: vscode.LanguageModelChat): LmModelHandle {
  return {
    id: m.id,
    family: m.family,
    name: m.name,
    // `countTokens` is missing before the VS Code that added it (engines is ^1.90): leave it out, and countCall falls back to chars/4.
    ...(typeof (m as { countTokens?: unknown }).countTokens === 'function' ? { countTokens: async (text: string): Promise<number> => m.countTokens(text) } : {}),
    async send(prompt: string): Promise<string> {
      const cancellation = new vscode.CancellationTokenSource();
      try {
        return await aiTurn(async () => {
          const response = await m.sendRequest([vscode.LanguageModelChatMessage.User(prompt)], {}, cancellation.token);
          let out = '';
          for await (const fragment of response.text) out += fragment;
          return out;
        });
      } finally {
        cancellation.dispose();
      }
    },
  };
}

const settings: RoleSettings = {
  wanted: (role) => vscode.workspace.getConfiguration('jobs').get<string>(`models.${role}`, '').trim() || undefined,
};

const warned = new Set<string>();

async function askMissing(info: { wanted: string; available: string[] }): Promise<DevelopmentChoice> {
  const use = 'Use my picker model this time';
  const answer = await askButtons(
    `J.O.B.S: the development model ${info.wanted} is not available in Copilot. J.O.B.S does not use a different model for development work unless you say so.`,
    [use],
    { detail: info.available.length ? `Copilot lists: ${info.available.slice(0, 12).join(', ')}.` : 'Copilot lists no chat model.' },
  );
  return answer === use ? 'use-pick' : 'stop';
}

export function summaryMaxChars(): number {
  const v = vscode.workspace.getConfiguration('jobs').get<number>('models.summaryMaxChars', DEFAULT_SUMMARY_MAX_CHARS);
  return Number.isFinite(v) ? Math.max(0, Math.floor(v)) : DEFAULT_SUMMARY_MAX_CHARS;
}

export function createModelServices(context: vscode.ExtensionContext): ModelServices {
  if (services) return services;
  const book = new ProbeBook();
  const usage = new UsageLog(context.globalStorageUri.fsPath);
  const provider = new RoutedLmProvider({
    lm: new VsCodeLm(),
    settings,
    decide: { askMissing },
    book,
    usage,
    credits: creditHook,
    log: (m) => console.log(m),
    report: resilience,
    warnOnce: (key, message) => {
      if (warned.has(key)) return;
      warned.add(key);
      void vscode.window.showWarningMessage(message);
    },
  });
  const wantedFor = (r: ModelRole): string => settings.wanted(r) ?? DEFAULT_MODELS[r];
  setModelsStatusProvider(() => statusFromProbes(book.all(), wantedFor, usage.today(), summaryMaxChars()));
  services = {
    provider,
    book,
    usage,
    summaryMaxChars,
    async probe() {
      const probes = await provider.probeAll(MODEL_ROLES);
      return probes;
    },
  };
  // A changed model list (and a changed `jobs.models.*`) runs the selection by role again. The signal names the roles that moved.
  contributeReload({
    models: {
      refresh: () =>
        refreshModels({
          book,
          provider,
          log: (m) => console.log(m),
        }),
    },
  });
  // `J.O.B.S: Check models`: probe now and say what each role resolved to.
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.models.check', async () => {
      await services!.probe();
      const lines = describeModelsStatus(modelsStatus());
      void askNote('The models J.O.B.S uses', { detail: lines.join('\n') });
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jobs.models')) {
        book.clear(); // a changed wish is looked up again on the next call
      }
    }),
  );
  return services;
}

export function getModelServices(): ModelServices | undefined {
  return services;
}
