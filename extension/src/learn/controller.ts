// E6 / M3: `J.O.B.S: Learned preferences`. Reviewing proposed rules, and
// viewing, editing and removing the approved ones. Free of `vscode`; the
// pickers are ports.
//
// Approval is the person's pick in a quick pick (the second approval surface
// the build plan allows, beside the A7 popup). Nothing is written to any
// instructions file except through `learn/approve`, `learn/edit` and
// `learn/remove`, each a deliberate act by the person, and the sidecar writes
// only J.O.B.S's own marked blocks.

import type { LearnSidecar } from './usage.js';

export interface Choice<T> {
  label: string;
  description?: string;
  detail?: string;
  value: T;
}

export interface LearnUi {
  pick<T>(title: string, items: Choice<T>[]): Promise<T | undefined>;
  pickMany<T>(title: string, items: Choice<T>[]): Promise<T[] | undefined>;
  input(title: string, value: string): Promise<string | undefined>;
  info(message: string): void;
  warn(message: string): void;
}

export interface LearnEnv {
  /** The user-scope Copilot instructions file the wizard installs, or undefined when not probed yet. */
  globalFile(): Promise<string | undefined>;
  /** Every repo folder J.O.B.S can resolve right now (open workspace folders). */
  repoPaths(): string[];
  enabled(): boolean;
}

export interface ProposalView {
  id: string;
  scope: 'mode' | 'repo';
  mode: string;
  repoNumber: number | null;
  kind: string;
  tool: string;
  text: string;
  count: number;
  days: number;
  negative: number;
}

export interface AnalysisView {
  status: 'not_enough_data' | 'ready';
  message: string;
  paused: boolean;
  proposals: ProposalView[];
}

export interface RuleView {
  id: string;
  scope: 'mode' | 'repo';
  mode: string;
  repoNumber: number | null;
  text: string;
  edited: boolean;
}

interface SyncView {
  written: string[];
  conflicts: string[];
  notes: string[];
  unresolvedRepos: number[];
}

function where(r: { scope: string; mode: string; repoNumber: number | null }): string {
  if (r.scope === 'repo') return r.repoNumber ? `repo #${r.repoNumber}` : 'one repo';
  return r.mode === 'dev' ? 'Dev mode' : r.mode === 'po' ? 'PO mode' : 'any mode';
}

export class LearnController {
  constructor(
    private readonly sidecar: LearnSidecar,
    private readonly storagePath: string,
    private readonly ui: LearnUi,
    private readonly env: LearnEnv,
  ) {}

  private async init(): Promise<void> {
    await this.sidecar.request('learn/init', { storagePath: this.storagePath });
  }

  private async fileArgs(): Promise<{ globalFile?: string; repoPaths: string[] }> {
    return { globalFile: await this.env.globalFile(), repoPaths: this.env.repoPaths() };
  }

  private report(sync: SyncView | undefined, did: string): void {
    if (!sync) {
      this.ui.info(did);
      return;
    }
    const parts = [did];
    if (sync.written.length) parts.push(`Updated: ${sync.written.join(', ')}.`);
    if (sync.unresolvedRepos.length) {
      parts.push(`Repo ${sync.unresolvedRepos.map((n) => `#${n}`).join(', ')} is not open, so its file is updated next time you change a rule with it open.`);
    }
    for (const n of sync.notes) parts.push(n);
    if (sync.conflicts.length) {
      this.ui.warn(`${parts.join(' ')} Not written, edited by hand: ${sync.conflicts.join('; ')}`);
    } else {
      this.ui.info(parts.join(' '));
    }
  }

  /** Show proposals; the person picks which to approve. Returns how many were approved. */
  async reviewProposals(): Promise<number> {
    await this.init();
    const a = await this.sidecar.request<AnalysisView>('learn/analyze', {});
    if (a.proposals.length === 0) {
      this.ui.info(a.message);
      return 0;
    }
    const picked = await this.ui.pickMany(
      'Learned preferences: approve the rules you want',
      a.proposals.map((p) => ({
        label: p.text,
        description: where(p),
        detail: `Seen ${p.count} times on ${p.days} days${p.negative ? `, ${p.negative} corrected or refused` : ''}. Nothing is written until you confirm.`,
        value: p.id,
      })),
    );
    if (!picked || picked.length === 0) return 0;
    const res = await this.sidecar.request<{ added: string[]; sync: SyncView }>('learn/approve', {
      ids: picked,
      approved: true,
      ...(await this.fileArgs()),
    });
    this.report(res.sync, `Added ${res.added.length} rule(s).`);
    return res.added.length;
  }

  /** The `J.O.B.S: Learned preferences` menu. */
  async manage(): Promise<void> {
    await this.init();
    type Action = { do: 'review' } | { do: 'pause'; paused: boolean } | { do: 'rule'; rule: RuleView };
    for (;;) {
      const list = await this.sidecar.request<{ paused: boolean; rules: RuleView[]; removedCount: number }>('learn/list', {});
      const items: Choice<Action>[] = list.rules.map((r) => ({
        label: r.text,
        description: `${where(r)}${r.edited ? ', edited' : ''}`,
        value: { do: 'rule', rule: r },
      }));
      if (items.length === 0) {
        items.push({ label: 'No learned rules yet.', description: 'Review proposals below once there is enough data.', value: { do: 'review' } });
      }
      items.push({ label: 'Review new proposals...', description: 'See what J.O.B.S has noticed', value: { do: 'review' } });
      items.push({
        label: list.paused ? 'Resume learning' : 'Pause learning',
        description: list.paused ? 'Learning is paused: nothing new is recorded' : 'Stop recording usage until you resume',
        value: { do: 'pause', paused: !list.paused },
      });
      const choice = await this.ui.pick(`Learned preferences (${list.rules.length} rule(s), ${list.removedCount} removed)`, items);
      if (!choice) return;
      if (choice.do === 'review') {
        await this.reviewProposals();
      } else if (choice.do === 'pause') {
        await this.setPaused(choice.paused);
      } else {
        await this.ruleMenu(choice.rule);
      }
    }
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.init();
    await this.sidecar.request('learn/pause', { paused });
    this.ui.info(paused ? 'Learning paused. Nothing new is recorded until you resume.' : 'Learning resumed.');
  }

  private async ruleMenu(rule: RuleView): Promise<void> {
    const act = await this.ui.pick<'edit' | 'remove'>(rule.text, [
      { label: 'Edit this rule', value: 'edit' },
      { label: 'Remove this rule', description: 'It leaves the file and is never proposed again', value: 'remove' },
    ]);
    if (act === 'edit') {
      const text = await this.ui.input('Edit the rule (one line)', rule.text);
      if (text === undefined || text.trim() === rule.text) return;
      try {
        const res = await this.sidecar.request<{ sync: SyncView }>('learn/edit', { id: rule.id, text, ...(await this.fileArgs()) });
        this.report(res.sync, 'Rule updated.');
      } catch (err) {
        this.ui.warn(err instanceof Error ? err.message : String(err));
      }
    } else if (act === 'remove') {
      const res = await this.sidecar.request<{ sync: SyncView }>('learn/remove', { id: rule.id, ...(await this.fileArgs()) });
      this.report(res.sync, 'Rule removed.');
    }
  }
}
