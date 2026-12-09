// `J.O.B.S: Promote to ticket` and `J.O.B.S: Re-key ticket` (the design notes
// milestone C11), the pure logic, free of `vscode` so it is unit-tested with
// fakes; panel.ts is the production wiring.
//
// Promote: you have untracked work on a branch (or on the default branch) and
// decide it deserves a ticket. The command refuses unless J.O.B.S is healthy
// and in Dev mode, asks which ticket it belongs to through the A7 decision,
// makes sure a branch exists, then hands the branch to the Rust pipeline
// mid-flight (`adhoc/run`).
//
//
// Re-key: a run under TASK-0000 is moved to a real key: branch name, PR title
// and a ledger entry. Rust plans it; `rekey.ts` runs the commands.

import { budgetParams } from '../live/budgetParams.js';
import { contextParams } from '../live/contextParams.js';
import type { BudgetLimits } from '../budget/ports.js';
import type { RepoResolver } from '../live/ports.js';
import type { DegradedGate, RunSidecar } from '../live/runEngine.js';
import { TICKET_KEY_RE } from '../live/ticketSource.js';
import type { ExecMode } from '../wizard/types.js';
import type { CommandRunner, FoundPr, PullRequestPort, WorkspaceGitPort } from './ports.js';
import { executeRekey, type RekeyPlanDto } from './rekey.js';
import { renderPrTitle } from '../devagent/pipeline/publish.js';
import type { CriteriaPlacement } from '../viewers/jira.js';

export const PLACEHOLDER_KEY = 'TASK-0000';

/** One option of the promotion decision, as the sidecar sends it. `action` is
 * what choosing it does; the popup shows `label` and `confidence`. */
export interface PromotionOption {
  label: string;
  confidence: number;
  recommended: boolean;
  action?: 'suggest_existing_ticket' | 'link_existing_ticket' | 'create_ticket_in_jira' | 'continue_as_placeholder';
}

/** an existing ticket J.O.B.S suggests for the work (adhoc/tickets.ts). */
export interface SuggestedTicket {
  key: string;
  title: string;
  status: string;
  /** Why it is suggested, in words. */
  reason: string;
}

/** The work being promoted: its repository, branch, default branch and the title the person gave it. */
export interface WorkRef {
  repo: string;
  branch: string;
  base: string;
  title: string;
  /** The ad-hoc item being promoted; its chat holds what the person asked for. */
  adhocId?: string;
}

/**
 */
export interface TicketChoicePort {
  suggest(work: WorkRef): Promise<SuggestedTicket[]>;
  create(work: WorkRef): Promise<{ key: string; title: string; criteria?: CriteriaPlacement } | { error: string }>;
}

export interface PromotionDecision {
  id: string;
  question: string;
  context: string;
  options: PromotionOption[];
}

export interface AdHocUi {
  /** The work's title (becomes the PR title and the branch slug); `undefined` when dismissed. */
  askTitle(defaultTitle: string): Promise<string | undefined>;
  /** The A7 three-option popup. 1-based; `undefined` when dismissed. */
  pickPromotionOption(decision: PromotionDecision): Promise<1 | 2 | 3 | undefined>;
  /** Asks for a ticket key; `undefined` when dismissed. */
  askTicketKey(purpose: 'link' | 'created' | 'rekey'): Promise<string | undefined>;
  /** the suggested tickets to pick from, then "Link to Jira ticket" and "Create new one"; `undefined` when dismissed. */
  pickSuggestion(list: readonly SuggestedTicket[]): Promise<{ key: string } | { other: 'link' | 'create' } | undefined>;
  withProgress<T>(title: string, task: (report: (message: string) => void) => Promise<T>): Promise<T>;
  info(message: string, action?: { label: string; run: () => void }): void;
  warn(message: string): void;
  error(message: string): void;
  incidentReady(reportPath: string): void;
  openUrl(url: string): void;
}

/**
 */
export interface WorkDirPort {
  choose(purpose: 'promote' | 'rekey', adhocId?: string): Promise<{ dir: string; why?: string } | { cancelled: true } | { none: string }>;
  use(dir: string): void;
}

/** ad-hoc work promoted to a ticket and not started yet: what Resume needs to carry on. */
export interface PendingPromotion {
  key: string;
  repo: string;
  branch: string;
  base: string;
  title: string;
  /** The checkout folder the work is in (when a WorkDirPort chose one). */
  dir?: string;
}

/**
 */
export interface PromotionHold {
  promoted(p: PendingPromotion, adhocId?: string): void;
  starting(p: PendingPromotion): void;
  progress(key: string, message: string): void;
  finished(key: string, result: AdHocResult): void;
}

export interface AdHocEngineDeps {
  sidecar: RunSidecar;
  degraded: () => DegradedGate | undefined;
  ui: AdHocUi;
  storagePath: string;
  git: WorkspaceGitPort;
  repos: RepoResolver;
  prs: PullRequestPort;
  runner: CommandRunner;
  cwd: string | undefined;
  /** `jobs.budget.*`, read per run (D5). */
  budget?: () => BudgetLimits;
  /** `jobs.context.maxChars` (D7), read per run. */
  maxContextChars?: () => number | undefined;
  /** `jobs.git.prTitle`, for a pull request whose branch is renamed to the standard. Left out, the default. */
  prTitle?: () => string | undefined;
  /** `jobs.git.branchPattern` (J4), read per run; the sidecar renders it. Left out, the default pattern applies. */
  branchPattern?: () => string | undefined;
  /** A pull request was opened and verified for this key. The host tells the master chat (a delivered ticket is a compaction boundary), as the pipeline host does. */
  onDelivered?: (key: string) => void;
  /** D3: ad-hoc work was linked with a real ticket (typed, created, or re-keyed from the placeholder). A change of work for the master chat. */
  onLinked?: (key: string, adhocId?: string) => void;
  /** left out, the commands run in `cwd` as before. */
  workDir?: WorkDirPort;
  /** the Jira side of the A7 options (suggest, create). Left out, those two are refused with why. */
  tickets?: TicketChoicePort;
  /**
   */
  closeout?: (input: { dir: string | undefined; key: string; repo: string; branch: string; base: string }) => Promise<{ ok: true; note: string } | { ok: false; reason: string }>;
  /** left out, a promotion runs at once (as before); with it, it waits for Resume or Don't start. */
  hold?: PromotionHold;
}

export type AdHocResult =
  | { kind: 'refused'; reason: string }
  | { kind: 'cancelled' }
  | { kind: 'promoted'; key: string }
  | { kind: 'resolved'; status: string; key: string; prUrl?: string; unfinished?: boolean }
  | { kind: 'rekeyed'; newKey: string; newBranch: string; commands: string[] }
  | { kind: 'error'; message: string };

interface AdHocRunResponse {
  status: 'resolved' | 'refused';
  key?: string;
  outcome?: { status?: string; pr_url?: string; stage?: string; reason?: string; secret_labels?: string[]; files_touched?: string[]; commits?: string[] };
  unfinished?: boolean;
  mergeBlocker?: string | null;
  incidentReport?: string | null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `feature/TASK-0000-add-a-limiter`, `jobs/task-0000-add-a-limiter` or `feature/add_a_limiter` -> `add a limiter`. */
export function titleFromBranch(branch: string): string {
  const leaf = branch.split('/').pop() ?? branch;
  const withoutKey = leaf.replace(/^[A-Za-z][A-Za-z0-9_]*-\d+-/, '');
  const words = withoutKey.replace(/[-_]+/g, ' ').trim();
  return words.length > 0 ? words : 'ad-hoc work';
}

/** `[TASK-0000] Add a limiter` -> `Add a limiter`. */
export function stripKeyTag(title: string): string {
  return title.replace(/^\[[A-Za-z0-9_-]+\]\s*/, '').trim();
}

export class AdHocEngine {
  private active = false;
  private currentRunId: string | undefined;
  /** The repository folder chosen for the current command (`workIn`); `cwd` when there is no WorkDirPort. */
  private dir: string | undefined;
  /** The key of the run in flight (its progress goes to the cockpit). */
  private currentKey: string | undefined;
  private reportProgress: (message: string) => void = () => {};

  constructor(private readonly deps: AdHocEngineDeps) {}

  private patternParam(): { pattern?: string } {
    const pattern = this.deps.branchPattern?.()?.trim();
    return pattern ? { pattern } : {};
  }

  get running(): boolean {
    return this.active;
  }

  /** The id of the ad-hoc run in flight; goes into the PR body's provenance marker. */
  get runId(): string | undefined {
    return this.currentRunId;
  }

  /** Called by the handlers' progress hook while `adhoc/run` is in flight. */
  progress(message: string): void {
    this.reportProgress(message);
    const key = this.currentKey;
    if (key && this.deps.hold) {
      try {
        this.deps.hold.progress(key, message);
      } catch (err) {
        console.log(`[jobs-adhoc] the cockpit could not be told: ${errorText(err)}`);
      }
    }
  }

  /** Runs still under TASK-0000 and not re-keyed (for the inbox, C1). */
  async listUnfinished(): Promise<{ key: string; branch?: string; prUrl?: string; reason?: string }[]> {
    const answer = await this.deps.sidecar.request<{ unfinished: { key: string; branch?: string; prUrl?: string; reason?: string }[] }>(
      'adhoc/unfinished',
      { storagePath: this.deps.storagePath },
    );
    return answer.unfinished;
  }

  // ------------------------------------------------------------ shared checks

  /** Degraded, Dev mode and kill switch: the three things that refuse a command before anything is asked. */
  private async preflight(commandName: string): Promise<string | undefined> {
    const { sidecar } = this.deps;
    const degradedRefusal = this.deps.degraded()?.refusalFor(['sidecar', 'mcp']);
    if (degradedRefusal) return degradedRefusal;

    let mode: ExecMode;
    try {
      mode = (await sidecar.request<{ mode: ExecMode }>('mode/init', { storagePath: this.deps.storagePath })).mode;
    } catch (err) {
      return `J.O.B.S could not confirm its mode, so nothing was started — ${errorText(err)}`;
    }
    if (mode !== 'dev') {
      return `${commandName} is a Dev-mode command and J.O.B.S is in PO mode, so nothing was started. Switch mode with "J.O.B.S: Switch Mode (Dev/PO)".`;
    }
    try {
      if ((await sidecar.request<{ stopped: boolean }>('control/status', {})).stopped) {
        return 'J.O.B.S is stopped, so nothing was started. Use "J.O.B.S: Resume" first.';
      }
    } catch (err) {
      return `J.O.B.S could not read the kill switch, so nothing was started — ${errorText(err)}`;
    }
    return undefined;
  }

  private refuse(reason: string): AdHocResult {
    this.deps.ui.warn(reason);
    return { kind: 'refused', reason };
  }

  private async answerDecision(id: string, answer: unknown): Promise<void> {
    try {
      await this.deps.sidecar.request('decision/answer', { id, answer });
    } catch (err) {
      this.deps.ui.warn(`J.O.B.S could not record your answer in the decision ledger — ${errorText(err)}`);
    }
  }

  /** Points the ports at the work's repository folder. A result means stop with it (cancelled, or no repository found). */
  private async workIn(purpose: 'promote' | 'rekey', adhocId?: string): Promise<AdHocResult | undefined> {
    this.dir = this.deps.cwd;
    const port = this.deps.workDir;
    if (!port) return undefined;
    let where: Awaited<ReturnType<WorkDirPort['choose']>>;
    try {
      where = await port.choose(purpose, adhocId);
    } catch (err) {
      return this.refuse(`J.O.B.S could not tell which repository the work is in, so nothing was started — ${errorText(err)}`);
    }
    if ('cancelled' in where) return { kind: 'cancelled' };
    if ('none' in where) return this.refuse(where.none);
    port.use(where.dir);
    this.dir = where.dir;
    if (where.why) this.deps.ui.info(where.why);
    return undefined;
  }

  /** The master chat's bookkeeping never breaks the run. */
  private notifyLinked(key: string, adhocId?: string): void {
    try {
      this.deps.onLinked?.(key, adhocId);
    } catch (err) {
      console.log(`[jobs-context] could not note the linked ad-hoc ticket: ${errorText(err)}`);
    }
  }

  private async askKey(purpose: 'link' | 'created' | 'rekey'): Promise<{ key: string } | { cancelled: true } | { invalid: string }> {
    const entered = await this.deps.ui.askTicketKey(purpose);
    if (entered === undefined) return { cancelled: true };
    const key = entered.trim().toUpperCase();
    if (key === PLACEHOLDER_KEY) {
      return { invalid: `${PLACEHOLDER_KEY} is the placeholder, not a real ticket. Choose "Continue as ${PLACEHOLDER_KEY}" if you have no ticket yet.` };
    }
    if (!TICKET_KEY_RE.test(key)) return { invalid: `'${entered.trim()}' is not a ticket key like ABC-123.` };
    return { key };
  }

  // ---------------------------------------------------------------- promote

  /** `adhocId`: the ad-hoc work being promoted (the cockpit's button); its chat's edits say which repository it is in. */
  async promote(target: { adhocId?: string } = {}): Promise<AdHocResult> {
    const { ui, sidecar, git } = this.deps;
    if (this.active) return this.refuse('An ad-hoc run is already in progress.');

    const refusal = await this.preflight('Promote to ticket');
    if (refusal) return this.refuse(refusal);

    const stop = await this.workIn('promote', target.adhocId);
    if (stop) return stop;

    let repo: string;
    let current: string;
    let defaultBranch: string;
    try {
      repo = await this.deps.repos.resolveRepo();
      current = await git.currentBranch();
      defaultBranch = await git.defaultBranch(repo);
    } catch (err) {
      return this.refuse(`J.O.B.S could not read this repository, so nothing was started — ${errorText(err)}`);
    }
    if (current === 'HEAD') {
      return this.refuse('This repository is on a detached HEAD, so there is no branch to promote. Check out a branch first.');
    }

    const title = (await ui.askTitle(titleFromBranch(current)))?.trim();
    if (title === undefined) return { kind: 'cancelled' };
    if (title.length === 0) return this.refuse('The work needs a title, so nothing was started.');

    // The A7 popup: which ticket does this belong to?
    let promoted: { status: string; decision?: PromotionDecision; outcome?: { reason?: string } };
    try {
      promoted = await sidecar.request('adhoc/promote', { storagePath: this.deps.storagePath, branch: current, title });
    } catch (err) {
      return this.refuse(`J.O.B.S could not raise the question, so nothing was started — ${errorText(err)}`);
    }
    if (promoted.status === 'refused' || !promoted.decision) {
      return this.refuse(promoted.outcome?.reason ?? 'The sidecar refused to start a promotion.');
    }
    const decision = promoted.decision;

    const pick = await ui.pickPromotionOption(decision);
    if (pick === undefined) {
      await this.answerDecision(decision.id, { kind: 'other', text: 'dismissed the question', why: null });
      return { kind: 'cancelled' };
    }
    const action = decision.options[pick - 1]?.action;
    const work: WorkRef = { repo, branch: current, base: defaultBranch, title, ...(target.adhocId ? { adhocId: target.adhocId } : {}) };
    const typedKey = async (purpose: 'link' | 'created'): Promise<{ key: string } | AdHocResult> => {
      const asked = await this.askKey(purpose);
      if ('cancelled' in asked) {
        await this.answerDecision(decision.id, { kind: 'other', text: 'dismissed the ticket key prompt', why: null });
        return { kind: 'cancelled' };
      }
      if ('invalid' in asked) {
        await this.answerDecision(decision.id, { kind: 'other', text: 'gave no valid ticket key', why: null });
        return this.refuse(asked.invalid);
      }
      return { key: asked.key };
    };
    const created = async (): Promise<{ key: string } | AdHocResult> => {
      const port = this.deps.tickets;
      if (!port) {
        await this.answerDecision(decision.id, { kind: 'other', text: 'creating a ticket is not available here', why: null });
        return this.refuse('J.O.B.S cannot reach Jira from here, so no ticket was created. Choose "Link to Jira ticket" with the key instead.');
      }
      await this.answerDecision(decision.id, { kind: 'chosen', option: pick, why: null });
      let made: Awaited<ReturnType<TicketChoicePort['create']>>;
      try {
        made = await ui.withProgress('J.O.B.S: creating the ticket in Jira', async (report) => (report('Drafting the ticket from the work'), port.create(work)));
      } catch (err) {
        return this.refuse(`The ticket was not created — ${errorText(err)}`);
      }
      if ('error' in made) return this.refuse(made.error);
      const where = made.criteria ? (made.criteria.in === 'field' ? `. Its acceptance criteria are in the field ${made.criteria.field}` : `. Its acceptance criteria are in the description: ${made.criteria.why}`) : '';
      ui.info(`Created ${made.key} in Jira: ${made.title}${where}`);
      return { key: made.key };
    };

    let key: string;
    let answered = false;
    if (action === 'continue_as_placeholder') {
      key = PLACEHOLDER_KEY;
    } else if (action === 'link_existing_ticket') {
      const got = await typedKey('link');
      if (!('key' in got)) return got;
      key = got.key;
      this.notifyLinked(key, target.adhocId);
    } else if (action === 'create_ticket_in_jira') {
      const got = await created();
      if (!('key' in got)) return got;
      key = got.key;
      answered = true;
      this.notifyLinked(key, target.adhocId);
    } else if (action === 'suggest_existing_ticket') {
      let list: SuggestedTicket[] = [];
      if (this.deps.tickets) {
        try {
          const port = this.deps.tickets;
          list = await ui.withProgress('J.O.B.S: looking for existing tickets', () => port.suggest(work));
        } catch (err) {
          ui.warn(`J.O.B.S could not search Jira (${errorText(err)}). Link a key or create a new one instead.`);
        }
      }
      const chosen = await ui.pickSuggestion(list);
      if (chosen === undefined) {
        await this.answerDecision(decision.id, { kind: 'other', text: 'dismissed the suggestions', why: null });
        return { kind: 'cancelled' };
      }
      const got = 'key' in chosen ? chosen : chosen.other === 'link' ? await typedKey('link') : await created();
      if (!('key' in got)) return got;
      key = got.key;
      answered = 'other' in chosen && chosen.other === 'create';
      this.notifyLinked(key, target.adhocId);
    } else {
      await this.answerDecision(decision.id, { kind: 'other', text: 'unrecognised promotion option', why: null });
      return this.refuse('J.O.B.S did not recognise that option, so nothing was started.');
    }
    if (!answered) await this.answerDecision(decision.id, { kind: 'chosen', option: pick, why: null });

    const promotion: PendingPromotion = { key, repo, branch: current, base: defaultBranch, title, ...(this.dir ? { dir: this.dir } : {}) };
    if (this.deps.hold) {
      try {
        this.deps.hold.promoted(promotion, target.adhocId);
      } catch (err) {
        console.log(`[jobs-adhoc] the promotion could not be noted in the cockpit: ${errorText(err)}`);
      }
      ui.info(`Promoted to ${key}. In the cockpit: Resume pushes the work and opens its draft pull request; Don't start leaves ${key} as it is.`);
      return { kind: 'promoted', key };
    }
    return this.run(promotion);
  }

  /**
   */
  async resume(p: PendingPromotion): Promise<AdHocResult> {
    if (this.active) return this.refuse('An ad-hoc run is already in progress.');
    const refusal = await this.preflight('Resume');
    if (refusal) return this.refuse(refusal);
    this.dir = p.dir ?? this.deps.cwd;
    if (p.dir) this.deps.workDir?.use(p.dir);
    let current: string;
    try {
      current = await this.deps.git.currentBranch();
    } catch (err) {
      return this.refuse(`J.O.B.S could not read the repository of ${p.key}, so nothing was started — ${errorText(err)}`);
    }
    if (current !== p.branch) {
      return this.refuse(`The checkout is on ${current} now, not on ${p.branch} where the work of ${p.key} was promoted. Switch back to ${p.branch}, then Resume.`);
    }
    return this.run(p);
  }

  private async run(p: PendingPromotion): Promise<AdHocResult> {
    const { ui, sidecar, git } = this.deps;
    const { key, repo, title } = p;
    // Checks and documentation first, on the branch as it is (before any rename, so a refusal leaves everything as it was).
    const closeout = this.deps.closeout;
    if (closeout) {
      let closed: Awaited<ReturnType<typeof closeout>>;
      try {
        closed = await ui.withProgress(`J.O.B.S: ${key}: checks and documentation`, async (report) => (report('Checks, then the documentation'), closeout({ dir: this.dir, key, repo, branch: p.branch, base: p.base })));
      } catch (err) {
        return this.refuse(`The checks and documentation of ${key} could not run, so nothing was pushed — ${errorText(err)}`);
      }
      if (!closed.ok) return this.refuse(closed.reason);
      ui.info(`${key}: ${closed.note}`);
    }
    let branch = p.branch;
    let wanted: string;
    try {
      wanted = (await sidecar.request<{ branch: string }>('adhoc/branchName', { key, title, ...this.patternParam() })).branch;
    } catch (err) {
      return this.refuse(`J.O.B.S could not work out the branch name for ${key}, so nothing was started — ${errorText(err)}`);
    }
    if (p.branch === p.base) {
      try {
        await git.createBranch(wanted);
      } catch (err) {
        return this.refuse(`J.O.B.S could not create the branch, so nothing was started — ${errorText(err)}`);
      }
      branch = wanted;
      ui.info(`Created branch ${branch}. Your changes came with you.`);
    } else if (wanted !== p.branch) {
      try {
        const pr = await this.deps.prs.find(repo, p.branch);
        const newPrTitle = renderPrTitle(this.deps.prTitle?.() ?? '', key, title);
        await executeRekey(this.deps.runner, this.dir, repo, { oldKey: key, newKey: key, oldBranch: p.branch, newBranch: wanted, newPrTitle }, pr, this.deps.prs);
        branch = wanted;
        ui.info(`Renamed ${p.branch} to ${wanted}, the branch standard for ${key}${pr ? `; pull request #${pr.number} follows it and is titled "${newPrTitle}"` : ''}.`);
      } catch (err) {
        return this.refuse(`J.O.B.S could not rename ${p.branch} to ${wanted} (the branch standard for ${key}), so nothing was started — ${errorText(err)}`);
      }
    }

    this.active = true;
    this.currentRunId = `adhoc-${Date.now().toString(36)}`;
    this.currentKey = key;
    const hold = this.deps.hold;
    const tell = (f: () => void): void => {
      try {
        f();
      } catch (err) {
        console.log(`[jobs-adhoc] the cockpit could not be told: ${errorText(err)}`);
      }
    };
    if (hold) tell(() => hold.starting({ ...p, branch }));
    let result: AdHocResult;
    try {
      await sidecar.request('mode/taskStarted', {});
      const response = await ui.withProgress(`J.O.B.S: ${key}`, async (report) => {
        this.reportProgress = report;
        report('Starting');
        return sidecar.request<AdHocRunResponse>('adhoc/run', {
          key,
          repo,
          branch,
          base: p.base,
          title,
          storagePath: this.deps.storagePath,
          ...budgetParams(this.deps.budget),
          ...contextParams(this.deps.maxContextChars),
        });
      });
      result = this.present(key, response);
    } catch (err) {
      const message = `J.O.B.S could not finish ${key} — ${errorText(err)}`;
      ui.error(message);
      result = { kind: 'error', message };
    } finally {
      this.active = false;
      this.currentRunId = undefined;
      this.currentKey = undefined;
      this.reportProgress = () => {};
      await sidecar.request('mode/taskFinished', {}).catch(() => undefined);
    }
    if (hold) tell(() => hold.finished(key, result));
    return result;
  }

  private present(key: string, response: AdHocRunResponse): AdHocResult {
    const { ui } = this.deps;
    if (response.incidentReport) ui.incidentReady(response.incidentReport);
    if (response.status === 'refused') {
      return this.refuse(response.outcome?.reason ?? 'The sidecar refused to start the run.');
    }
    const outcome = response.outcome ?? {};
    const status = outcome.status ?? 'unknown';
    switch (status) {
      case 'verified': {
        const url = outcome.pr_url;
        try {
          this.deps.onDelivered?.(key);
        } catch (err) {
          // The master chat's bookkeeping never breaks a delivered run.
          console.log(`[jobs-context] could not note the delivered ad-hoc ticket: ${errorText(err)}`);
        }
        ui.info(
          `${key}: pull request ready for review, checked against git (${outcome.commits?.length ?? 0} commit(s), ${outcome.files_touched?.length ?? 0} file(s)). It is not merged.`,
          url ? { label: 'Open PR', run: () => ui.openUrl(url) } : undefined,
        );
        if (response.unfinished) {
          ui.warn(`${key}: this pull request is under the placeholder ${PLACEHOLDER_KEY} and is flagged unfinished. Run "J.O.B.S: Re-key ticket" once you have the real key. It will not be merged before then.`);
        }
        return { kind: 'resolved', status, key, prUrl: url, unfinished: response.unfinished === true };
      }
      case 'secret_blocked':
        ui.error(`${key}: the pull request was held back — the diff looks like it contains a secret (${(outcome.secret_labels ?? []).join(', ')}).`);
        return { kind: 'resolved', status, key };
      case 'stopped':
        ui.info(`${key}: stopped at the "${outcome.stage ?? 'current'}" step. Nothing further was done.`);
        return { kind: 'resolved', status, key };
      case 'failed':
        ui.error(`${key}: failed at the "${outcome.stage ?? 'unknown'}" step — ${outcome.reason ?? 'no reason given'}.`);
        return { kind: 'resolved', status, key };
      default:
        ui.error(`${key}: the run ended in an unrecognised state ('${status}').`);
        return { kind: 'resolved', status, key };
    }
  }

  // ----------------------------------------------------------------- re-key

  async rekey(): Promise<AdHocResult> {
    const { ui, sidecar, git } = this.deps;
    if (this.active) return this.refuse('An ad-hoc run is in progress; re-key once it has finished.');

    const refusal = await this.preflight('Re-key ticket');
    if (refusal) return this.refuse(refusal);

    const stop = await this.workIn('rekey');
    if (stop) return stop;

    let repo: string;
    let branch: string;
    let pr: FoundPr | undefined;
    try {
      repo = await this.deps.repos.resolveRepo();
      branch = await git.currentBranch();
      pr = await this.deps.prs.find(repo, branch);
    } catch (err) {
      return this.refuse(`J.O.B.S could not read this repository, so nothing was changed — ${errorText(err)}`);
    }
    const isPlaceholder = branch.startsWith(`jobs/${PLACEHOLDER_KEY.toLowerCase()}-`) || (pr?.title ?? '').startsWith(`[${PLACEHOLDER_KEY}]`);
    if (!isPlaceholder) {
      return this.refuse(`This branch (${branch}) is not a ${PLACEHOLDER_KEY} run, so there is nothing to re-key.`);
    }

    const asked = await this.askKey('rekey');
    if ('cancelled' in asked) return { kind: 'cancelled' };
    if ('invalid' in asked) return this.refuse(asked.invalid);

    const title = pr ? stripKeyTag(pr.title) : titleFromBranch(branch);
    let plan: RekeyPlanDto & { status: string; outcome?: { reason?: string } };
    try {
      plan = await sidecar.request('adhoc/rekeyPlan', {
        storagePath: this.deps.storagePath,
        oldKey: PLACEHOLDER_KEY,
        newKey: asked.key,
        branch,
        title,
        ...this.patternParam(),
        ...(pr ? { currentPrTitle: pr.title } : {}),
      });
    } catch (err) {
      return this.refuse(`J.O.B.S could not plan the re-key, so nothing was changed — ${errorText(err)}`);
    }
    if (plan.status !== 'planned') {
      return this.refuse(plan.outcome?.reason ?? 'The sidecar refused the re-key.');
    }

    let commands: string[];
    try {
      commands = (await executeRekey(this.deps.runner, this.dir, repo, plan, pr, this.deps.prs)).commands;
    } catch (err) {
      const message = errorText(err);
      ui.error(`J.O.B.S ${message}`);
      return { kind: 'error', message };
    }
    try {
      await sidecar.request('adhoc/rekeyRecord', {
        storagePath: this.deps.storagePath,
        oldKey: PLACEHOLDER_KEY,
        newKey: asked.key,
        oldBranch: plan.oldBranch,
        newBranch: plan.newBranch,
        ...(pr ? { prUrl: pr.url } : {}),
      });
    } catch (err) {
      ui.warn(`The re-key worked but could not be written to the ledger — ${errorText(err)}`);
    }
    ui.info(
      `Re-keyed ${PLACEHOLDER_KEY} to ${asked.key}: branch is now ${plan.newBranch}${pr ? `, pull request titled "${plan.newPrTitle}"` : ' (no pull request was open)'}.`,
      pr ? { label: 'Open PR', run: () => ui.openUrl(pr.url) } : undefined,
    );
    this.notifyLinked(asked.key);
    return { kind: 'rekeyed', newKey: asked.key, newBranch: plan.newBranch, commands };
  }
}
