// Live reload. When a setting, a credential, the Jira connector's config or the Copilot model list changes, everything that
// remembered the old value is told, in one place, so nothing needs "Developer: Reload Window". vscode-free: the editor wiring
// (`reloadVscode.ts`) turns the events into calls on this class, and the tests drive it with fakes.
//
// What "told" means, per kind of change (see `settingsChanged` and the methods below):
//   repo        the Inbox feed forgets its host and readers; the viewers clear their failure state and read again
//   host        the same, plus the detected host, the credentials and the old account's ETags
//   network     (http.proxy ...) the failure state goes, so a fix shows on the next refresh
//   jira        the board's failure state goes; a changed connector setting restarts the connector
//   confluence  J.O.B.S's Confluence client forgets its remembered token and address (a changed `jobs.confluence.*`, a stored token)
//   cadence     the Inbox timer is re-armed with the new delay at once
//   ignore      the lists are drawn again with the new patterns
//   models      the model probe is run again
//   context     the status bar is drawn again
// chat mode, the agent timings, notification settings and the like are read where they are used, so nothing has to be told.

import type { TimerPort } from '../inbox/types.js';

export type ChangeKind = 'repo' | 'host' | 'network' | 'jira' | 'confluence' | 'connector' | 'cadence' | 'ignore' | 'models' | 'context' | 'read-on-use';

/** Which kinds of change an `onDidChangeConfiguration` event carries. `affects` is `e.affectsConfiguration`. */
export function kindsOf(affects: (section: string) => boolean): ChangeKind[] {
  const out: ChangeKind[] = [];
  const add = (kind: ChangeKind, ...sections: string[]): void => {
    if (sections.some(affects)) out.push(kind);
  };
  add('repo', 'jobs.repo', 'jobs.routing');
  add('host', 'jobs.github.host', 'github-enterprise.uri');
  add('network', 'http.proxy', 'http.proxyStrictSSL', 'http.proxySupport');
  add('jira', 'jobs.jira');
  add('confluence', 'jobs.confluence');
  add('connector', 'jobs.atlassian');
  add('cadence', 'jobs.inbox');
  add('ignore', 'jobs.prs.ignore', 'jobs.tickets.ignore');
  add('models', 'jobs.models', 'jobs.chat.model');
  add('context', 'jobs.context', 'jobs.budget');
  add('read-on-use', 'jobs.handoff', 'jobs.agentPollIntervalSeconds', 'jobs.agentMaxWaitMinutes', 'jobs.notify', 'jobs.backlog', 'jobs.git', 'jobs.dev', 'jobs.learn', 'jobs.adhoc');
  return out;
}

/** Which credential a SecretStorage key is: the GitHub token (`jobs.github.pat.<host>`), the Confluence token (`jobs.secret.confluence-token`), or a Jira / Atlassian secret (`jobs.secret.<id>`). */
export function credentialOfSecret(key: string): 'github' | 'jira' | 'confluence' | undefined {
  if (key.startsWith('jobs.github.pat.')) return 'github';
  if (key === 'jobs.secret.confluence-token') return 'confluence'; // a separate key on purpose: a Jira PAT is not valid for Confluence
  if (key.startsWith('jobs.secret.confluence-token@')) return 'confluence'; // the token of another Confluence (a project of jobs.projects)
  if (key.startsWith('jobs.secret.servicenow-')) return undefined; // the ServiceNow client secret: its own client resets on it (servicenow/vscodeServiceNow.ts), it is not a Jira credential
  if (key.startsWith('jobs.secret.')) return 'jira';
  return undefined;
}

/** What a viewer (PRs, Tickets) offers the reload. Both calls are cheap and harmless when the page is closed. */
export interface ReloadViewer {
  /** Clears the failure state and the wait in force. */
  reset(): void;
  /** Reads again, but only when the page is open. */
  refresh(): void;
  /** Draws the page again from what it holds (new ignore patterns). */
  redraw(): void;
}

export interface ReloadPorts {
  /** The Inbox feed. */
  feed?: {
    rearm(): void;
    reconfigure(change: { host?: boolean; credentials?: boolean; jira?: boolean; failures?: boolean }): Promise<void>;
    /** An automatic-style poll (it never asks for a token). */
    poll(): Promise<unknown>;
    /** Draws the Inbox page again. */
    redraw(): void;
  };
  viewers?: readonly ReloadViewer[];
  /** `GhRepoResolver`'s default host. */
  defaultHost?: { reset(): void };
  /** The PR services' ETag memory and identity. */
  prServices?: { reset(): void };
  /** J.O.B.S's own GitHub client. */
  github?: { resetCredentials(host?: string): void; whoami(host: string): Promise<string> };
  /** The host `whoami` is asked about. */
  hostNow?: () => Promise<string>;
  /** J.O.B.S's own Jira client: forgets its remembered token, fields and address (a changed `jobs.jira.*`, a stored token, a proxy). */
  jira?: { reset(): void };
  /** J.O.B.S's own Confluence client: forgets its remembered token and address (a changed `jobs.confluence.*`, a stored token, a proxy). */
  confluence?: { reset(): void };
  /** The Jira connector (every instance: the live run's and the Inbox's own). */
  connector?: { restart(changedAt?: number): void };
  /** Copilot model selection by role. */
  models?: { refresh(): Promise<string[] | void> | string[] | void };
  /** The context token meter. */
  contextBar?: { refresh(): void };
  /** The one visible signal: a short, non-modal line ("Settings applied", "Signed in as X"). */
  signal(text: string): void;
  log?(line: string): void;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class LiveReload {
  /** Reloads applied, for tests. */
  applied = 0;

  constructor(private readonly p: ReloadPorts) {}

  private async safe(what: string, fn: () => void | Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.p.log?.(`[jobs-reload] ${what} failed: ${message(err)}`);
    }
  }

  /** The viewers: forget the failure, and read again if the page is open. */
  private async viewersAfterFix(): Promise<void> {
    for (const v of this.p.viewers ?? []) {
      await this.safe('reset a viewer', () => v.reset());
      await this.safe('refresh a viewer', () => v.refresh());
    }
  }

  /** Forget everything that was true of the old host or account; read again. */
  private async worldChanged(change: { host?: boolean; credentials?: boolean; jira?: boolean; failures?: boolean }): Promise<void> {
    if (change.host) {
      this.p.defaultHost?.reset();
      this.p.github?.resetCredentials();
    }
    if (change.credentials) this.p.github?.resetCredentials();
    if (change.host || change.credentials) this.p.prServices?.reset();
    await this.safe('reconfigure the feed', () => this.p.feed?.reconfigure(change));
    await this.viewersAfterFix();
    await this.safe('poll the feed', () => this.p.feed?.poll());
  }

  /** A configuration event, already coalesced. `kinds` come from `kindsOf`. */
  async settingsChanged(kinds: readonly ChangeKind[], changedAt?: number): Promise<void> {
    if (kinds.length === 0) return;
    const has = (k: ChangeKind): boolean => kinds.includes(k);
    if (has('host')) await this.worldChanged({ host: true });
    else if (has('repo')) await this.worldChanged({ host: true, credentials: false });
    else if (has('network') || has('jira') || has('connector')) {
      this.p.jira?.reset();
      this.p.confluence?.reset();
      if (has('connector')) this.p.connector?.restart(changedAt);
      await this.worldChanged({ failures: true, ...(has('connector') ? { jira: true } : {}) });
    }
    if (has('confluence') && !has('network') && !has('jira') && !has('connector')) this.p.confluence?.reset(); // nothing else reads Confluence, so no feed or viewer is redrawn
    if (has('cadence')) this.p.feed?.rearm();
    if (has('ignore')) {
      for (const v of this.p.viewers ?? []) await this.safe('redraw a viewer', () => v.redraw());
      await this.safe('redraw the inbox', () => this.p.feed?.redraw());
    }
    if (has('models')) await this.refreshModels();
    if (has('context') || has('models')) await this.safe('refresh the context meter', () => this.p.contextBar?.refresh());
    this.applied++;
    this.p.signal('Settings applied');
  }

  private async refreshModels(): Promise<string[]> {
    let changes: string[] = [];
    await this.safe('refresh the models', async () => {
      const r = await this.p.models?.refresh();
      if (Array.isArray(r)) changes = r;
    });
    return changes;
  }

  /** The Copilot model list changed: selection by role runs again. Quiet unless a role now resolves to another model. */
  async modelsChanged(): Promise<void> {
    const changes = await this.refreshModels();
    await this.safe('refresh the context meter', () => this.p.contextBar?.refresh());
    if (changes.length > 0) {
      this.applied++;
      this.p.signal(`Models updated: ${changes.join('; ')}`);
    }
  }

  /** `mcp.json` (the Jira connector's launch config and URLs) was edited: start the connector again with it. */
  async mcpConfigChanged(changedAt?: number): Promise<void> {
    this.p.jira?.reset(); // the wizard's address (JIRA_URL in mcp.json) is the Jira client's fallback address
    this.p.connector?.restart(changedAt);
    await this.safe('reconfigure the feed', () => this.p.feed?.reconfigure({ jira: true }));
    await this.viewersAfterFix();
    await this.safe('poll the feed', () => this.p.feed?.poll());
    this.applied++;
    this.p.signal('Jira connector config applied');
  }

  /**
   * A credential changed: the GitHub token or sign-in (`github`), or a Jira PAT or token (`jira`). Cached clients and logins are
   * dropped, the failure state is cleared (a fix shows on the next refresh), the viewers read again, and the signal says who is
   * signed in now.
   */
  async credentialsChanged(which: 'github' | 'jira' | 'confluence', changedAt?: number): Promise<void> {
    if (which === 'confluence') {
      this.p.confluence?.reset();
      this.applied++;
      this.p.signal('Confluence credential applied');
      return;
    }
    if (which === 'jira') {
      this.p.jira?.reset();
      this.p.confluence?.reset(); // Confluence falls back to the Jira token ("Same token as Jira")
      this.p.connector?.restart(changedAt);
      await this.safe('reconfigure the feed', () => this.p.feed?.reconfigure({ jira: true }));
      await this.viewersAfterFix();
      await this.safe('poll the feed', () => this.p.feed?.poll());
      this.applied++;
      this.p.signal('Jira credential applied');
      return;
    }
    this.p.defaultHost?.reset(); // gh may now be signed in to another host
    this.p.github?.resetCredentials();
    this.p.prServices?.reset();
    await this.safe('reconfigure the feed', () => this.p.feed?.reconfigure({ credentials: true }));
    let who: string | undefined;
    await this.safe('ask who is signed in', async () => {
      const host = await this.p.hostNow?.();
      if (host) who = await this.p.github?.whoami(host);
    });
    await this.viewersAfterFix();
    await this.safe('poll the feed', () => this.p.feed?.poll());
    this.applied++;
    this.p.signal(who ? `Signed in as ${who}` : 'GitHub credential changed');
  }
}

/**
 * Collects events that arrive in a burst (one edit of settings.json raises several `onDidChangeConfiguration`; a sign-in raises
 * several session events) and hands them over once, `delayMs` after the last one.
 */
export class Coalescer<T> {
  private pending: T[] = [];
  private timer: unknown;

  constructor(
    private readonly timers: TimerPort,
    private readonly delayMs: number,
    private readonly flush: (items: T[]) => void,
  ) {}

  push(item: T): void {
    this.pending.push(item);
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => this.now(), this.delayMs);
  }

  /** Hands over what is waiting, now. */
  now(): void {
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    const items = this.pending;
    this.pending = [];
    if (items.length > 0) this.flush(items);
  }

  dispose(): void {
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = [];
  }
}
