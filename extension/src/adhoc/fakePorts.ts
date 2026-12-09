// Deterministic fakes for the ad-hoc ports, used by *.test.ts. Every fake
// records what it was asked so tests assert the exact calls.

import type { RepoResolver } from '../live/ports.js';
import type { DegradedGate, RunSidecar } from '../live/runEngine.js';
import type { AdHocUi, PromotionDecision, SuggestedTicket } from './engine.js';
import type { FoundPr, OpenPrRequest, PullRequestPort, WorkspaceGitPort } from './ports.js';

export type SidecarResponder = (method: string, params: unknown) => unknown;

export class FakeAdHocSidecar implements RunSidecar {
  readonly calls: { method: string; params: unknown }[] = [];

  constructor(private readonly responder: SidecarResponder) {}

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    const result = this.responder(method, params);
    if (result instanceof Error) throw result;
    return result as T;
  }

  get methods(): string[] {
    return this.calls.map((c) => c.method);
  }

  paramsOf(method: string): unknown {
    return this.calls.find((c) => c.method === method)?.params;
  }
}

export class FakeWorkspaceGit implements WorkspaceGitPort {
  readonly created: string[] = [];
  constructor(
    public branch = 'main',
    private readonly defaultName = 'main',
  ) {}
  async currentBranch(): Promise<string> {
    return this.branch;
  }
  async defaultBranch(): Promise<string> {
    return this.defaultName;
  }
  async createBranch(name: string): Promise<void> {
    this.created.push(name);
    this.branch = name;
  }
}

export class FakePullRequests implements PullRequestPort {
  readonly opened: OpenPrRequest[] = [];
  constructor(public existing: FoundPr | undefined = undefined) {}
  async find(): Promise<FoundPr | undefined> {
    return this.existing;
  }
  readonly retitled: { number: number; title: string }[] = [];
  async open(request: OpenPrRequest): Promise<{ url: string }> {
    this.opened.push(request);
    return { url: 'https://example.invalid/pr/1' };
  }
  async retitle(_repo: string, number: number, title: string): Promise<void> {
    this.retitled.push({ number, title });
  }
}

export class FixedRepos implements RepoResolver {
  async resolveRepo(): Promise<string> {
    return 'example-org/example-repo';
  }
}

export const healthyGate: () => DegradedGate = () => ({ refusalFor: () => undefined });

export interface UiScript {
  title?: string | undefined;
  pick?: 1 | 2 | 3 | undefined;
  keys?: (string | undefined)[];
  /** what the suggestions picker answers. */
  suggestion?: { key: string } | { other: 'link' | 'create' } | undefined;
}

export class FakeAdHocUi implements AdHocUi {
  readonly infos: string[] = [];
  readonly warns: string[] = [];
  readonly errors: string[] = [];
  readonly keyPurposes: string[] = [];
  readonly decisions: PromotionDecision[] = [];
  readonly opened: string[] = [];

  constructor(private readonly script: UiScript) {}

  async askTitle(): Promise<string | undefined> {
    return 'title' in this.script ? this.script.title : 'Add a limiter';
  }
  async pickPromotionOption(decision: PromotionDecision): Promise<1 | 2 | 3 | undefined> {
    this.decisions.push(decision);
    return this.script.pick;
  }
  async askTicketKey(purpose: 'link' | 'created' | 'rekey'): Promise<string | undefined> {
    this.keyPurposes.push(purpose);
    return (this.script.keys ?? []).shift();
  }
  readonly suggestionLists: SuggestedTicket[][] = [];
  async pickSuggestion(list: readonly SuggestedTicket[]): Promise<{ key: string } | { other: 'link' | 'create' } | undefined> {
    this.suggestionLists.push([...list]);
    return this.script.suggestion;
  }
  async withProgress<T>(_title: string, task: (report: (message: string) => void) => Promise<T>): Promise<T> {
    return task(() => undefined);
  }
  info(message: string): void {
    this.infos.push(message);
  }
  warn(message: string): void {
    this.warns.push(message);
  }
  error(message: string): void {
    this.errors.push(message);
  }
  incidentReady(): void {}
  openUrl(url: string): void {
    this.opened.push(url);
  }
}
