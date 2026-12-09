// Production wiring for `J.O.B.S: Refine story` (the design notes P5): ties
// the vscode-free RefineEngine to the real editor, a QuickPick and the
// question webview. Never imported by a test — same split as
// decide/panel.ts vs decide/engine.ts. The model is reached only through
// the sidecar's `model/request` -> `vscode.lm` (models/routing.ts);
// nothing here has a network path of its own.

import * as vscode from 'vscode';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { readContextMaxChars } from '../live/settings.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import type { SidecarManager } from '../sidecarManager.js';
import { RefineEngine } from './engine.js';
import { PoLocalState } from './actions/state.js';
import type { PoUi, ResumeChoice } from './ports.js';
import type { OpenSession, PoAnswer, PoComplete, PoProgress, PoQuestion } from './types.js';
import { uiOptionsFor } from '../ui/assets.js';
import { buildQuestionHtml } from './webviewHtml.js';
import { askPick, askPickText, askText, type AskItem } from '../cockpit/pageAskVscode.js';

/** One reusable webview that shows a stop and resolves with the answer. */
export class QuestionPanel {
  private panel: vscode.WebviewPanel | undefined;
  private pending: ((answer: PoAnswer | undefined) => void) | undefined;

  constructor(
    private readonly viewType = 'jobs.refineStory',
    private readonly title = 'J.O.B.S: Refine story',
  ) {}

  ask(question: PoQuestion, progress: PoProgress): Promise<PoAnswer | undefined> {
    return new Promise((resolve) => {
      this.pending?.(undefined);
      this.pending = resolve;
      const panel = this.ensurePanel();
      panel.reveal(undefined, true);
      void panel.webview.postMessage({ type: 'question', question, progress });
    });
  }

  close(): void {
    this.pending = undefined;
    this.panel?.dispose();
  }

  private settle(answer: PoAnswer | undefined): void {
    const resolve = this.pending;
    this.pending = undefined;
    resolve?.(answer);
  }

  private ensurePanel(): vscode.WebviewPanel {
    if (this.panel) return this.panel;
    const panel = vscode.window.createWebviewPanel(this.viewType, this.title, vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    panel.webview.html = buildQuestionHtml(uiOptionsFor(panel.webview));
    panel.webview.onDidReceiveMessage((message: unknown) => {
      const msg = message as { type?: string; answer?: PoAnswer; questionId?: string };
      if (msg?.type === 'answer' && msg.answer) {
        this.settle(msg.answer);
      } else if (msg?.type === 'pause') {
        this.settle(undefined);
      }
    });
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.settle(undefined);
    });
    this.panel = panel;
    return panel;
  }
}

class VsCodePoUi implements PoUi {
  private readonly questions = new QuestionPanel();

  async pickStory(): Promise<string | undefined> {
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const selected = editor.document.getText(editor.selection).trim();
      if (selected) return selected;
      const whole = editor.document.getText().trim();
      if (whole && whole.length <= 20_000) {
        const use = await askPickText('J.O.B.S: Refine story', [`Refine the open file (${vscode.workspace.asRelativePath(editor.document.uri)})`, 'Paste or type a story instead'], { placeholder: 'Which story?' });
        if (!use) return undefined;
        if (use.startsWith('Refine')) return whole;
      }
    }
    return askText('J.O.B.S: Refine story', { prompt: 'Paste the story (As a / I want / So that, optionally with Given/When/Then)' });
  }

  async chooseResume(sessions: OpenSession[]): Promise<ResumeChoice | undefined> {
    const items: AskItem<ResumeChoice>[] = [
      ...sessions.map((s): AskItem<ResumeChoice> => ({
        label: `Resume: ${s.title.slice(0, 60)}`,
        description: `${s.answered} of ${s.total} answered`,
        value: { kind: 'resume', sessionId: s.sessionId },
      })),
      { label: 'Start a new story', value: { kind: 'new' } },
    ];
    return askPick('J.O.B.S: Refine story', items, { placeholder: 'You have an unfinished refinement' });
  }

  askQuestion(question: PoQuestion, progress: PoProgress): Promise<PoAnswer | undefined> {
    return this.questions.ask(question, progress);
  }

  showResult(result: PoComplete): void {
    this.questions.close();
    void vscode.workspace.openTextDocument({ content: result.storyText, language: 'markdown' }).then((doc) => {
      void vscode.window.showTextDocument(doc, { preview: false });
    });
    void vscode.window
      .showInformationMessage(
        `J.O.B.S: story refined (${result.progress.total} questions resolved).`,
        'Open resolution log',
      )
      .then((picked) => {
        if (picked) {
          void vscode.workspace.openTextDocument(vscode.Uri.file(result.logPath)).then((doc) => {
            void vscode.window.showTextDocument(doc, { preview: false });
          });
        }
      });
  }

  info(message: string): void {
    void vscode.window.showInformationMessage(message);
  }

  warn(message: string): void {
    void vscode.window.showWarningMessage(message);
  }

  error(message: string): void {
    void vscode.window.showErrorMessage(message);
  }
}

/** Registers `jobs.refineStory` (`J.O.B.S: Refine story`). */
export function registerRefineStory(
  context: vscode.ExtensionContext,
  sidecar: SidecarManager,
  getDegraded: () => DegradedMonitor | undefined,
): RefineEngine {
  const engine = new RefineEngine({
    sidecar,
    degraded: getDegraded,
    ui: new VsCodePoUi(),
    storagePath: context.globalStorageUri.fsPath,
    workspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    budget: () => vsCodeBudgetSettings.read(),
    maxContextChars: readContextMaxChars,
    phases: new PoLocalState(context.workspaceState), // the same memento the PO cockpit reads
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.refineStory', (arg?: { key?: string }) => {
      engine.refineStory(typeof arg?.key === 'string' ? { key: arg.key } : {}).catch((err: unknown) => {
        console.log(`[jobs-po] refine story failed — ${err instanceof Error ? err.message : String(err)}`);
      });
    }),
  );
  return engine;
}
