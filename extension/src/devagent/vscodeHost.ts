// E2: the VS Code side of the developer agent. The only devagent file that imports
// `vscode`; never imported by a test. Edits go in through one `workspace.applyEdit`
// (so one Undo in each editor reverts them), the files are saved so the working tree
// has them, and the native diff view shows before against after. Nothing here stages,
// commits or pushes: the one process is the read-only status in gitStatus.ts.

import { suspendedReason } from '../autonomy/state.js';
import { killGate } from './killGate.js';
import * as vscode from 'vscode';
import { askYes } from '../cockpit/pageAskVscode.js';
import { join, relative } from 'node:path';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { getApprovalPort } from '../autonomy/register.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import { inboxSources } from '../inbox/panel.js';
import { readContextMaxChars, readRouting } from '../live/settings.js';
import { refusalFor } from '../lmtools/core.js';
import { noteToolTrace } from '../learn/hub.js';
import type { SidecarManager } from '../sidecarManager.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { DevAgentEngine, resultText, type DevAgentInput, type DevAgentResult, type DevAgentUi, type DevAgentWorkspace, type FileChange } from './engine.js';
import { PorcelainStatus } from './gitStatus.js';
import { buildDeveloper, buildFormatter, createPipelineRunner, manifestToolSchemas, watchAutoAllow } from './pipeline/host.js';
import { lazyActionPorts } from '../lmtools/devActionHost.js';
import type { DeveloperPort } from './pipeline/developer.js';
import { repoMapFor } from './pipeline/multiRepo.js';
import type { PipelineLocalResult, PipelineRunInput } from './pipeline/session.js';

const BEFORE_SCHEME = 'jobs-devagent-before';
const MAX_DIFF_TABS = 5;

class BeforeContent implements vscode.TextDocumentContentProvider {
  private readonly texts = new Map<string, string>();
  private n = 0;
  put(rel: string, text: string): vscode.Uri {
    const id = String(++this.n);
    this.texts.set(id, text);
    return vscode.Uri.from({ scheme: BEFORE_SCHEME, path: `/${rel}`, query: id });
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.texts.get(uri.query) ?? '';
  }
}

class VsCodeWorkspace implements DevAgentWorkspace {
  constructor(private readonly before: BeforeContent) {}

  root(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  activeFile(): string | undefined {
    const root = this.root();
    const doc = vscode.window.activeTextEditor?.document;
    if (!root || !doc || doc.uri.scheme !== 'file') return undefined;
    const rel = relative(root, doc.uri.fsPath);
    return rel && !rel.startsWith('..') ? rel.split(/[\\/]/).join('/') : undefined;
  }

  async read(rel: string): Promise<string | undefined> {
    const root = this.root();
    if (!root) return undefined;
    const uri = vscode.Uri.file(join(root, rel));
    const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
    if (open) return open.getText();
    try {
      return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    } catch {
      return undefined;
    }
  }

  /** A file in another checkout of a multi-repo ticket. */
  async readIn(checkout: string, rel: string): Promise<string | undefined> {
    const uri = vscode.Uri.file(join(checkout, rel));
    const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
    if (open) return open.getText();
    try {
      return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    } catch {
      return undefined;
    }
  }

  async applyAndSave(changes: FileChange[]): Promise<boolean> {
    const edit = new vscode.WorkspaceEdit();
    for (const c of changes) {
      const uri = vscode.Uri.file(c.abs);
      if (c.deleted) {
        // The writer's delete edit.
        edit.deleteFile(uri, { ignoreIfNotExists: true });
      } else if (c.before === undefined) {
        edit.createFile(uri, { ignoreIfExists: true });
        edit.insert(uri, new vscode.Position(0, 0), c.after);
      } else {
        const doc = await vscode.workspace.openTextDocument(uri);
        edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), c.after);
      }
    }
    if (!(await vscode.workspace.applyEdit(edit))) return false;
    for (const c of changes) {
      if (c.deleted) continue;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(c.abs));
      await doc.save();
    }
    return true;
  }

  async showDiffs(changes: FileChange[]): Promise<void> {
    for (const c of changes.slice(0, MAX_DIFF_TABS)) {
      await vscode.commands.executeCommand('vscode.diff', this.before.put(c.path, c.before ?? ''), vscode.Uri.file(c.abs), `J.O.B.S: ${c.path} (before <-> now)`, {
        preview: false,
      });
    }
    await vscode.commands.executeCommand('workbench.view.scm');
  }
}

class VsCodeUi implements DevAgentUi {
  // The kill switch holds here too: while it is engaged no question is asked (devagent/killGate.ts).
  confirm = killGate(
    suspendedReason,
    (message) => void vscode.window.showWarningMessage(message),
    async (title: string, detail: string, applyLabel: string): Promise<boolean> => askYes(title, detail, applyLabel),
  );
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

export interface DevAgentRunner {
  run(input: DevAgentInput): Promise<DevAgentResult>;
  /** The same, as the text an LM tool or a log line returns. */
  runText(input: DevAgentInput): Promise<string>;
  /** A pipeline run (J5): the same writer on the ticket branch, with an approval popup before the commit. */
  runPipeline(input: PipelineRunInput): Promise<PipelineLocalResult>;
}

export function createDevAgent(context: vscode.ExtensionContext, sidecar: SidecarManager, getDegraded: () => DegradedMonitor | undefined): DevAgentRunner {
  const before = new BeforeContent();
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(BEFORE_SCHEME, before));
  const workspace = new VsCodeWorkspace(before);
  const storagePath = context.globalStorageUri.fsPath;
  // The model services may not be up when the engine is built: the Developer slot is built on first use.
  let built: DeveloperPort | undefined;
  const developer: DeveloperPort = {
    async propose(req) {
      built ??= buildDeveloper(sidecar, storagePath, join(context.extensionPath, 'agents'), (line) => console.log(line));
      return built ? built.propose(req) : { status: 'model_unavailable', message: 'The model services are not up yet. Nothing was changed.', widened: false };
    },
  };
  const engine = new DevAgentEngine({
    sidecar,
    storagePath,
    workspace,
    git: new PorcelainStatus(new NodeCommandRunner(), workspace.root()),
    ui: getApprovalPort(context).ui(new VsCodeUi()), // every question goes through the one approval port
    tickets: {
      getTicket: (key) => {
        const s = inboxSources();
        if (!s) throw new Error('the ticket source is not ready yet');
        return s.tickets.getTicket(key);
      },
    },
    // Kill switch, degraded mode and the Dev-only mode lock: the same gate as every E1 tool.
    gate: async (needs) => (await refusalFor({ mode: 'dev' }, { sidecar, degraded: getDegraded, storagePath })) ?? (needs.includes('mcp') ? getDegraded()?.refusalFor(needs) : undefined),
    budget: () => vsCodeBudgetSettings.read(),
    maxContextChars: readContextMaxChars,
    // A ticket across several repos (jobs.routing.repos with local paths): each edit's `repo` picks its checkout.
    repos: () => {
      const root = workspace.root();
      return root ? repoMapFor({ routing: readRouting().repos, root, primaryName: readRouting().defaultRepo }) : undefined;
    },
    trace: (line) => {
      console.log(line);
      noteToolTrace(line);
    },
    // The Developer slot (ONE call, the Developer agent file, the sub-plan's model), the actions it asks for (run by J.O.B.S through the live paths), the formatter and the toolset's schemas.
    // Absent model services: the sidecar's writer, as before.
    proposer: developer,
    actionPorts: lazyActionPorts,
    formatter: buildFormatter(() => [join(storagePath, 'repos')]),
    toolSchema: manifestToolSchemas(context.extensionPath),
  });
  watchAutoAllow(context);
  const pipeline = createPipelineRunner(sidecar, storagePath, engine, context, { budget: () => vsCodeBudgetSettings.read(), maxContextChars: readContextMaxChars });
  return {
    run: (input) => engine.run(input),
    runPipeline: (input) => pipeline(input),
    runText: async (input) => resultText(await engine.run(input)),
  };
}
