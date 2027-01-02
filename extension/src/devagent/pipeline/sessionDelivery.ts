// Documents, commit, push and the pull request. One layer of PipelineSession (session.ts); each layer uses only the ones below it.
import type { DevAgentResult } from '../engine.js';
import { blockedFilesMessage, type CommitResult, type PipelineGitPort } from './gitOps.js';
import { commitHeadline, fitCommitMessage, huskyCommitPattern, renderCommitMessage } from './messages.js';
import { deliver, deliverMany, type PublishDeps, type PushApproval, type RepoDelivery } from './publish.js';
import { fullDocsApprovalTitle, docsApprovalDetail, docsApprovalDetailMany, docsApprovalTitleMany, docsForRepo, docsForRepos, type DocsManyAnswer, type DocsOutcome, type DocsStepInput } from './docsStep.js';
import { type GateAnswer } from './gates.js';
import type { ChangeFile } from '../../cockpit/ledger.js';
import { emitPhase } from './progress.js';
import { type PushConsent } from './pushConsent.js';
import type { ProofAttestation } from '../../testing/proof.js';
import { type PipelineSettings, type RunCtx, type CommittedResult, type VerifiedResult, type CommitPrep, DOCS_FAILED, SECRET_HIT, prNotes, type RepoOutcome, type PipelineLocalResult, type ScanAnswer, MAX_FILES_SHOWN } from './sessionParts.js';
import { SessionChecks } from './sessionChecks.js';

export abstract class SessionDelivery extends SessionChecks {
  protected notesOf(ctx: RunCtx, docs: string | undefined, files: readonly string[]): { notes?: string[] } {
    const notes = [...prNotes(docs, files, ctx.state ? this.planTargets(ctx.state) : []), ...(ctx.minorFindings?.length ? [`Self-Review's minor findings, not fixed (worth a look in review): ${ctx.minorFindings.map((f) => f.replace(/\s+/g, ' ').slice(0, 300)).join('; ')}`] : [])];
    return notes.length ? { notes } : {};
  }

  /** The run's proof, kept for the merge (the person may attach it to the Jira ticket then). */
  protected async keepProof(ctx: RunCtx, key: string, local: Pick<VerifiedResult, 'verdicts'>, pr: string | undefined): Promise<void> {
    if (!this.deps.testing || !ctx.proof) return;
    // Each criterion in its own words, with how it was shown beyond the suites (a hand check, outside evidence, the Testing agent's real run)
    const texts = ctx.state ? await this.acceptanceFor(ctx.state.key, ctx.state.ticket).catch(() => [] as string[]) : [];
    const agent = ctx.agentTested?.outcome;
    // the Testing agent's word counts as a real check only when it ran something beyond the suites (a call to a served app, a container, a device)
    const real = !!agent && (agent.attempts.some((a) => a.served) || agent.ran.some((r) => r.ok && /^(curl|grpcurl|docker|xcrun|adb)\b/.test(r.command)));
    const criteria = local.verdicts.map((v) => {
      const text = texts.find((t) => t.split(':')[0]!.trim().toUpperCase() === v.acc.toUpperCase()) ?? texts[Number(/\d+/.exec(v.acc)?.[0] ?? 0) - 1];
      const attested: ProofAttestation[] = [];
      if (v.proof) attested.push(v.proof.by === 'person' ? { how: 'hand', what: /^you\b/.test(v.proof.who) ? 'by the developer, on the J.O.B.S Validation question' : `by ${v.proof.who}` } : { how: 'outside', what: v.proof.what, ...(v.proof.ref ? { ref: v.proof.ref } : {}) });
      const probe = real ? agent!.verdicts.find((a) => a.acc.toUpperCase() === v.acc.toUpperCase() && a.status === 'proven') : undefined;
      if (probe) attested.push({ how: 'probe', what: probe.how });
      return { acc: v.acc, met: v.met, reason: v.reason, ...(v.proof ? { by: v.proof.who } : {}), ...(text ? { text } : {}), ...(attested.length ? { attested } : {}) };
    });
    const beyond = ctx.beyond?.map((b) => ({ what: b.what, ...(b.test ? { tested: true } : {}) }));
    await this.deps.testing.keep({ key, runId: ctx.runId, at: Date.now(), ...ctx.proof, criteria, ...(beyond?.length ? { beyond } : {}), ...(pr ? { pr } : {}) }).catch((err: unknown) => this.deps.trace(`[jobs-devagent] the proof of ${key} was not kept: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** Push and the pull request for a verified result. The push was answered with the commit, so it is not asked again; a "revise" answer to the pull request question comes back as `{ revise }`. */
  protected async publishStep(ctx: RunCtx, local: VerifiedResult, publish: PublishDeps, key: string, pushApproval: PushApproval): Promise<PipelineLocalResult | { revise: string }> {
    this.stepStart('pr', ctx.runId);
    const { git, ui, sidecar, storagePath, trace } = { ...this.deps, git: ctx.git };
    if (local.repos && local.repos.length > 0) return this.publishMany(ctx, local, publish, key, pushApproval);
    const done = await deliver(
      { git, ui, sidecar, storagePath, trace, runId: ctx.runId, pushApproval, unverifiedGoes: this.deps.autonomy?.flow?.() === true, protectedBranches: this.deps.settings().protectedBranches, publish: ctx.worktree ? { ...publish, cwd: ctx.root } : publish },
      { key, title: local.title, summary: local.summary, branch: local.branch, sha: local.sha, message: local.message, filesChanged: local.filesChanged, commands: local.commands, ...(ctx.alreadyFailing?.length ? { alreadyFailing: ctx.alreadyFailing } : {}), verdicts: local.verdicts, ...(local.unverified ? { unverified: local.unverified } : {}), ...this.notesOf(ctx, local.docs, local.filesChanged), ...(ctx.accountable?.length ? { accountable: ctx.accountable } : {}), ...(ctx.beyond?.length ? { beyond: ctx.beyond } : {}), ...(ctx.proof ? { evidence: ctx.proof } : {}) },
    );
    if (done.kind === 'revise') return { revise: done.instructions };
    if (done.kind === 'delivered') {
      await this.keepProof(ctx, key, local, done.prUrl);
      return { kind: 'delivered', branch: local.branch, sha: local.sha, message: local.message, filesChanged: local.filesChanged, commands: local.commands, ...(ctx.alreadyFailing?.length ? { alreadyFailing: ctx.alreadyFailing } : {}), verdicts: local.verdicts, retries: local.retries, prUrl: done.prUrl, reused: done.reused, ...(local.docs ? { docs: local.docs } : {}), ...(local.unverified ? { unverified: local.unverified } : {}) };
    }
    if (done.kind === 'not_delivered') return { ...local, notDelivered: done.reason };
    return { kind: 'delivery_failed', step: done.step, branch: local.branch, sha: local.sha, filesChanged: local.filesChanged, detail: done.detail, pushed: done.pushed, ...(done.incidentReport ? { incidentReport: done.incidentReport } : {}) };
  }

  /** R9: the docs step for every touched repo, as the closing step before the commit. The documents are WRITTEN into the worktree (they go out in the one commit).
   * Declined or failed where the repository has a documentation structure, the run stops before the push (`{ stop }`). Stage Q: ONE docs question for all the repos; a "revise" answer comes back as `{ revise }`. */
  protected async docsStep(ctx: RunCtx, local: CommittedResult, key: string): Promise<{ docs: string; roots: string[]; notUpdated?: true } | { revise: string } | { stop: string; incidentReport?: string }> {
    const docs = this.deps.docs!;
    const { ui, sidecar, storagePath, trace } = this.deps;
    const git = ctx.git;
    const settings = this.deps.settings();
    const multi = this.deps.repos;
    const outcomes = this.outcomesOf(local);
    const inputs: { o: RepoOutcome; input: DocsStepInput }[] = [];
    for (const o of outcomes) {
      const isPrimary = o.repo === this.primaryName();
      const port = isPrimary ? undefined : multi?.others.find((x) => x.entry.name === o.repo);
      const wt = isPrimary ? undefined : ctx.others.get(o.repo);
      const repoGit = isPrimary ? git : (wt?.git ?? port?.git);
      const root = isPrimary ? ctx.root : (wt?.root ?? port?.entry.root);
      if (!repoGit || !root) continue;
      const establish = (await this.deps.docsEstablish?.(key, root).catch(() => false)) === true;
      const establishScope = establish ? await this.deps.docsScope?.(root).catch(() => undefined) : undefined;
      if (establish) trace(`[jobs-devagent] docs${local.repos ? ` in ${o.repo}` : ''}: ${key} is the documentation ticket, so every source of the repository is documented`);
      inputs.push({
        o,
        input: { key, git: repoGit, root, ...(local.repos ? { label: o.repo } : {}), docs, ui, sidecar, storagePath, commitMessage: fitCommitMessage(renderCommitMessage(await this.commitTemplate(repoGit, key, settings.commitMessage), key, 'Update docs for the touched files'), key, 'Update docs for the touched files', huskyCommitPattern(await repoGit.commitMsgHook?.().catch(() => undefined))), commit: false, trace, ...(establish ? { establish } : {}), ...(establishScope ? { establishScope } : {}) },
      });
    }
    const asDocs = (a: GateAnswer): DocsManyAnswer => (a.action === 'pick' || a.action === 'recheck' || a.action === 'choose' ? { action: 'decline' } : a);
    // The docs of the touched files are part
    // of the change and are written without a question. Only the documentation ticket's run (every source of the repository: long and costly) asks.
    const touchedOnly = inputs.every((x) => !x.input.establish);
    const noQuestion = (files: number, requests: number): void =>
      trace(`[jobs-devagent] docs: the documentation of the ${files} touched file(s) is updated as part of the change (~${requests} model request${requests === 1 ? '' : 's'}), no question`);
    let outs: DocsOutcome[];
    let revise: string | undefined;
    emitPhase(ctx.runId, 'docs', { id: 'docs', label: 'Update the docs', status: 'running' });
    if (inputs.length > 1) {
      const many = await docsForRepos(
        inputs.map((x) => x.input),
        async (costs) => {
          if (touchedOnly) {
            noQuestion(costs.reduce((n, c) => n + c.cost.files.length, 0), costs.reduce((n, c) => n + c.cost.modelRequests, 0));
            return { action: 'approve' };
          }
          const a = await this.askStep(ctx, key, 'docs', {
            title: docsApprovalTitleMany(costs),
            detail: docsApprovalDetailMany(costs),
            label: 'Update docs',
            action: 'docs-commit',
            repos: costs.map((c) => ({ repo: c.repo, files: c.cost.files })),
          });
          this.noteAuto('docs', a);
          return asDocs(a);
        },
      );
      outs = many.results;
      revise = many.revise;
    } else {
      let again: string | undefined;
      outs = await Promise.all(
        inputs.map((x) =>
          docsForRepo({
            ...x.input,
            confirm: async (cost) => {
              if (!x.input.establish) {
                noQuestion(cost.files.length, cost.modelRequests);
                return true;
              }
              const a = await this.askStep(ctx, key, 'docs', {
                title: fullDocsApprovalTitle(cost, local.repos ? x.o.repo : undefined),
                detail: docsApprovalDetail(cost),
                label: 'Update docs',
                action: 'docs-commit',
                repos: [{ repo: x.o.repo, files: cost.files }],
              });
              this.noteAuto('docs', a);
              if (a.action === 'revise') again = a.instructions;
              return a.action === 'approve' || a.action === 'approve-subset';
            },
            takeRevise: () => again,
          }),
        ),
      );
      revise = again;
    }
    if (revise) {
      emitPhase(ctx.runId, 'docs', { id: 'docs', label: 'Update the docs', status: 'sent-back' });
      return { revise };
    }
    const results: { repo: string; out: DocsOutcome }[] = [];
    inputs.forEach((x, i) => results.push({ repo: x.o.repo, out: outs[i]! }));
    // A repository with no recognised structure gets no document piecemeal; a documentation ticket is suggested instead.
    const bare = results.filter((r) => r.out.kind === 'no-structure');
    if (bare.length > 0) {
      trace(`[jobs-devagent] docs: no documentation structure in ${bare.map((r) => r.repo).join(', ')}; a documentation ticket is suggested`);
      try {
        this.deps.suggestDocsTicket?.(bare.map((r) => ({ repo: r.repo, root: inputs.find((x) => x.o.repo === r.repo)!.input.root })), key);
      } catch {
        // a suggestion never stops the run
      }
    }
    const written = results.filter((r) => r.out.kind === 'written');
    const failed = results.filter((r) => r.out.kind === 'failed');
    const declined = results.filter((r) => r.out.kind === 'declined');
    // The documentation is part of the change where the repository has it: declined, or held back by a secret, nothing is pushed and no
    // pull request opens. A writer that could not write it (the model) is different: the change goes on, marked not verified.
    const secret = failed.some((r) => r.out.kind === 'failed' && SECRET_HIT.test(r.out.message));
    if (declined.length > 0 || secret) {
      emitPhase(ctx.runId, 'docs', { id: 'docs', label: 'Update the docs', status: 'failed', detail: declined.length > 0 ? 'declined' : 'not written' });
      const why = [
        declined.length > 0 ? `The documentation of ${declined.map((r) => r.repo).join(', ')} is part of the change and was declined.` : '',
        failed.length > 0 ? `${DOCS_FAILED} ${failed.map((r) => (r.out.kind === 'failed' ? r.out.message : '')).join(' ')}` : '',
      ].filter(Boolean).join(' ');
      const report = failed.map((r) => (r.out.kind === 'failed' ? r.out.incidentReport : undefined)).find((x) => x);
      trace(`[jobs-devagent] docs: the run stops before the push (${declined.length > 0 ? 'declined' : 'not written'})`);
      return { stop: `${why} Nothing was pushed and no pull request was opened: a pull request opens only with its documentation up to date. The work stays in the run's worktree; Resume asks the docs question again.${report ? ' A breakage report was written.' : ''}`, ...(report ? { incidentReport: report } : {}) };
    }
    const partial = written.flatMap((r) => (r.out.kind === 'written' ? (r.out.partial ?? []) : []));
    const parts = [
      written.length > 0 ? `Docs for the touched files were updated (${written.map((r) => (r.out.kind === 'written' ? r.out.files.join(', ') : '')).join(', ')}) and are committed with the rest.` : '',
      results.some((r) => r.out.kind === 'skipped') ? `Docs needed no change (${results.filter((r) => r.out.kind === 'skipped').map((r) => `${inputs.length > 1 ? `${r.repo}: ` : ''}${r.out.kind === 'skipped' ? r.out.reason : ''}`).join('; ')}).` : '',
      bare.length > 0 ? `No documentation structure in ${bare.map((r) => r.repo).join(', ')}, so no document was written; a documentation ticket was suggested.` : '',
      partial.length > 0 ? `Partial source: the docs writer was shown only part of ${partial.join(', ')} (the rest as an outline); their documents say so.` : '',
    ].filter(Boolean);
    if (failed.length > 0) {
      // the failure starts the summary: the pull request's notes pick it up by this prefix (prNotes)
      const why = `${DOCS_FAILED} ${failed.map((r) => (r.out.kind === 'failed' ? r.out.message : '')).join(' ')}`;
      trace('[jobs-devagent] docs: not written; the change goes on marked not verified');
      emitPhase(ctx.runId, 'docs', { id: 'docs', label: 'Update the docs', status: 'failed', detail: 'not written; going on' });
      return { docs: [why, ...parts].join(' '), notUpdated: true, roots: written.map((r) => inputs.find((x) => x.o.repo === r.repo)!.input.root) };
    }
    const summary = parts.join(' ') || 'Docs were not updated (nothing to do).';
    emitPhase(ctx.runId, 'docs', { id: 'docs', label: 'Update the docs', status: 'done', detail: written.length > 0 ? `${written.length} repo(s)` : bare.length === results.length ? 'no documentation structure' : 'nothing to update' });
    return { docs: summary, roots: results.filter((r) => r.out.kind === 'written').map((r) => inputs.find((x) => x.o.repo === r.repo)!.input.root) };
  }

  /** The Commit & Push question: ONE question for the commit and the push, across every repo ("Commit and push N files in R repos?"). Without a publish step, or for work
   * the checks could not prove, it is only the commit. */
  protected async askCommitPush(ctx: RunCtx, key: string, preps: CommitPrep[], single: boolean, opts: { push: boolean; note?: string; changed: ChangeFile[]; tests?: string; weakened?: string; consent?: PushConsent; personal?: string }): Promise<GateAnswer> {
    const stat = new Map(opts.changed.map((f) => [`${f.repo ?? ''}\u0000${f.path}`, f]));
    const line = (label: string | undefined, file: string): string => {
      const s = stat.get(`${label ?? ''}\u0000${file}`);
      return s ? `${file} (+${s.added} -${s.removed})` : file;
    };
    const repos = preps.map((p) => ({ repo: p.label ?? this.primaryName(), files: p.files.map((f) => line(p.label, f)) }));
    const message = preps[0]!.commitMessage;
    const total = preps.reduce((n, p) => n + p.files.length, 0);
    // What the branch
    // carries against its base, every file, besides what this commit adds
    const carried = opts.push ? await Promise.all(preps.map(async (p) => [...new Set([...(await p.target.git.filesChanged().catch(() => [] as string[])), ...p.files])].sort())) : undefined;
    const pushTotal = carried ? carried.reduce((n, f) => n + f.length, 0) : total;
    const verb = opts.push ? `commit and push` : `commit`;
    const extra = pushTotal > total ? ` (${total} in this commit, ${pushTotal - total} already on the branch)` : '';
    const caveat = opts.push && opts.note ? `Not verified: ${opts.note}. Every check passed; Commit and push pushes it as it is, on your word, and the pull request lists each criterion as the checker saw it. ` : '';
    const after = opts.push
      ? caveat + `After the commit J.O.B.S pushes each branch (the repositories' pre-push hooks run, nothing is forced), then asks to open the pull request${opts.note ? ' (a change that is not verified is always asked, whatever autonomy is on)' : ' (unless autonomy or jobs.dev.allowPushAndPrWithoutAsking opens it for you)'}. It never merges.`
      : `Nothing is pushed${opts.note ? ` (not verified: ${opts.note})` : ''}.`;
    const hooks = single ? "Your repository's commit hooks run, and if one rejects the commit it goes back to Development; nothing is bypassed." : "Each repository's own commit hooks run, and if one rejects the commit it goes back to Development; nothing is bypassed.";
    const sections = preps
      .map((p) => {
        const shown = p.files.slice(0, MAX_FILES_SHOWN).map((f) => line(p.label, f)).join('\n');
        const more = p.files.length > MAX_FILES_SHOWN ? `\n... and ${p.files.length - MAX_FILES_SHOWN} more` : '';
        const all = carried?.[preps.indexOf(p)] ?? [];
        const before = all.filter((f) => !p.files.includes(f));
        const already = before.length ? `\n\nAlready on the branch (committed earlier, pushed with it), ${before.length} file(s):\n${before.slice(0, MAX_FILES_SHOWN).join('\n')}${before.length > MAX_FILES_SHOWN ? `\n... and ${before.length - MAX_FILES_SHOWN} more` : ''}` : '';
        return `${p.label ? `${p.label} (${p.branch}), ` : `${p.branch}, `}${p.files.length} file(s)${already ? ' in this commit' : ''}:\n${shown}${more}${already}`;
      })
      .join('\n\n');
    const weakened = opts.weakened ? `This change weakens or removes tests (J.O.B.S never does that on its own; approve only if you mean it):\n${opts.weakened}\n\n` : '';
    const consent = opts.consent ? opts.consent.text + String.fromCharCode(10, 10) : '';
    return this.askStep(ctx, key, 'commit-push', {
      title: `J.O.B.S: ${verb} ${pushTotal} file${pushTotal === 1 ? '' : 's'}${extra} in ${preps.length} repo${preps.length === 1 ? '' : 's'}${single ? ` (${preps[0]!.branch})` : ` (${preps.map((p) => p.label).join(', ')})`}?`,
      detail: `${weakened}${consent}Message:\n${message}\n\n${sections}\n\n${opts.tests ? `Tests: unit tests; ${opts.tests}.\n\n` : ''}${hooks} ${after} Answer in chat to send the work back to Development, or to ${opts.push ? 'push only some repos' : 'commit only some repos'}.`,
      label: opts.push ? 'Commit and push' : 'Commit',
      action: 'git-commit',
      repos,
      ...(opts.weakened ? { guard: 'weakens or removes a test' } : {}),
      // A workflow or a destructive migration adds its own guard (joined with the weakening one when both apply).
      ...(opts.consent?.guard ? { guard: [opts.weakened ? 'weakens or removes a test' : '', opts.consent.guard].filter(Boolean).join('; ') } : {}),
      // A push of
      // work that is not verified is the person's to answer, so autonomy never takes it
      ...(opts.personal && !opts.weakened && !opts.consent?.guard ? { guard: opts.personal } : {}),
    });
  }

  /** Steps 3 and 3b for ONE checkout: the secret checks. Nothing is staged or committed here. */
  protected async prepareCommit(
    target: { git: PipelineGitPort; branch: string; label?: string },
    key: string,
    title: string,
    settings: PipelineSettings,
    written: Extract<DevAgentResult, { kind: 'applied' }>,
    ownFiles: string[],
    committedOk = false,
    type?: string,
  ): Promise<{ stop: PipelineLocalResult } | { prep: CommitPrep }> {
    const { sidecar } = this.deps;
    const git = target.git;
    const at = target.label ? ` in ${target.label}` : '';

    // 3. A failed result stays uncommitted: a probable secret is never committed.
    const status = await git.statusPaths().catch(() => [] as string[]);
    const files = status.length > 0 ? status : ownFiles;
    if (written.secrets) {
      return {
        stop: {
          ...(await this.secretReport()),
          kind: 'uncommitted',
          reason: `${written.secrets.count} probable secret(s) (${written.secrets.labels.join(', ')}) are in the edits, so nothing was committed. Remove them in the working tree, then run it again.`,
          files,
        },
      };
    }
    if (status.length === 0) {
      // Work committed outside the pipeline (adopted, or resumed with its commits): nothing new to commit, its local commits are pushed as they are.
      const onBranch = committedOk ? await git.filesChanged().catch(() => [] as string[]) : [];
      if (onBranch.length > 0 && (await git.branchDiff().catch(() => '')).trim()) {
        return { prep: { target, files: onBranch, at, ...(target.label ? { label: target.label } : {}), branch: target.branch, title, commitMessage: `(nothing new to commit: the local commit(s) already on ${target.branch} are pushed as they are)`, committed: true } };
      }
      return { stop: { kind: 'uncommitted', reason: `git shows nothing changed in the working tree${at}, so there is nothing to commit.`, files: [] } };
    }

    // 3b. Before anything is staged: no new secret-named file, and no probable secret in what `git add -A` would stage.
    const blocked = await git.blockedFiles().catch(() => [] as string[]);
    if (blocked.length > 0) return { stop: { kind: 'uncommitted', reason: `${target.label ? `${target.label}: ` : ''}${blockedFilesMessage(blocked)}`, files, ...(await this.secretReport()) } };
    const pending = await git.pendingDiff().catch(() => '');
    const pendingScan = pending ? await sidecar.request<ScanAnswer>('review/scanSecrets', { diff: pending }).catch(() => undefined) : undefined;
    if (pendingScan?.found) {
      return {
        stop: {
          ...(await this.secretReport()),
          kind: 'uncommitted',
          reason: `${pendingScan.count} probable secret(s) (${pendingScan.labels.join(', ')}) are in what would be staged${at}, so nothing was committed. Remove them in the working tree, then run it again.`,
          files,
        },
      };
    }
    const template = await this.commitTemplate(git, key, settings.commitMessage);
    const headline = commitHeadline(title, type, template);
    const rendered = renderCommitMessage(template, key, headline);
    const commitMessage = fitCommitMessage(rendered, key, headline, huskyCommitPattern(await git.commitMsgHook?.().catch(() => undefined)));
    if (commitMessage !== rendered) this.deps.trace(`[jobs-devagent] commit message fitted to the repo's commit-msg hook${at}: ${commitMessage}`);
    return { prep: { target, files, at, ...(target.label ? { label: target.label } : {}), branch: target.branch, title, commitMessage } };
  }

  /** Steps 5 and 6 for ONE checkout, after the commit was approved: the commit (hooks run) and what the branch changed. */
  protected async runCommit(p: CommitPrep, written: Extract<DevAgentResult, { kind: 'applied' }>): Promise<PipelineLocalResult> {
    const { sidecar } = this.deps;
    const git = p.target.git;
    const { files, at, commitMessage } = p;

    // 5. Commit. Hooks run; a rejection fails the step with the hook's message. The local commits of adopted work are kept as they are.
    const done: CommitResult = p.committed ? { ok: true, sha: (await git.shortHead?.().catch(() => undefined)) ?? 'HEAD' } : await git.commit(commitMessage);
    if (!done.ok) {
      this.deps.trace('[jobs-devagent] pipeline commit rejected');
      let incidentReport: string | undefined;
      try {
        incidentReport = (await sidecar.request<{ incidentReport?: string | null }>('devagent/commitFailed', { storagePath: this.deps.storagePath })).incidentReport ?? undefined;
      } catch {
        // The report is best effort; the failure itself is already shown with the hook's words.
      }
      return { kind: 'commit_failed', hook: p.target.label ? `${p.target.label}:\n${done.message}` : done.message, files, ...(done.timedOut ? { timedOut: true as const } : {}), ...(incidentReport ? { incidentReport } : {}) };
    }

    // 6. What the branch changed comes from git, never from this run's memory (J8), and its diff is scanned.
    const filesChanged = await git.filesChanged().catch(() => files);
    const diff = await git.branchDiff().catch(() => '');
    const scan = diff ? await sidecar.request<ScanAnswer>('review/scanSecrets', { diff }).catch(() => undefined) : undefined;
    this.deps.trace(p.committed ? `[jobs-devagent] pipeline kept the local commit(s) made outside the pipeline (HEAD ${done.sha}), ${filesChanged.length} file(s) changed on the branch${at}` : `[jobs-devagent] pipeline committed ${done.sha}, ${filesChanged.length} file(s) changed on the branch${at}`);
    return {
      kind: 'committed',
      branch: p.branch,
      sha: done.sha,
      message: commitMessage,
      title: p.title,
      summary: written.summary,
      filesChanged,
      ...(scan?.found ? { secrets: { count: scan.count, labels: scan.labels } } : {}),
    };
  }

  /** A later repo that did not commit: say which repos already did, so nothing is a surprise on the branches. */
  protected withEarlier(r: PipelineLocalResult, outcomes: RepoOutcome[]): PipelineLocalResult {
    if (outcomes.length === 0) return r;
    const note = `Already committed (not pushed): ${outcomes.map((o) => `${o.repo} ${o.sha} on ${o.branch}`).join('; ')}.`;
    if (r.kind === 'uncommitted') return { ...r, reason: `${r.reason} ${note}` };
    if (r.kind === 'commit_failed') return { ...r, hook: `${r.hook}\n${note}` };
    return r;
  }

  /** Push and a pull request per repo, each behind its own approval, only now that EVERY repo verified (see publish.ts). */
  protected async publishMany(ctx: RunCtx, local: VerifiedResult, publish: PublishDeps, key: string, pushApproval: PushApproval): Promise<PipelineLocalResult | { revise: string }> {
    const { ui, sidecar, storagePath, trace } = this.deps;
    const git = ctx.git;
    const repos = local.repos ?? [];
    const multi = this.deps.repos;
    const deliveries: RepoDelivery[] = [];
    for (const o of repos) {
      const isPrimary = o.repo === this.primaryName();
      const port = isPrimary ? undefined : multi?.others.find((x) => x.entry.name === o.repo);
      const wt = isPrimary ? undefined : ctx.others.get(o.repo);
      deliveries.push({
        repo: o.repo,
        git: isPrimary ? git : (wt?.git ?? port?.git ?? git),
        ghRepo: isPrimary ? publish.repo : (port?.ghRepo ?? publish.repo),
        cwd: isPrimary ? (ctx.worktree ? ctx.root : publish.cwd) : (wt?.root ?? port?.entry.root),
        facts: { key, title: local.title, summary: local.summary, branch: o.branch, sha: o.sha, message: o.message, filesChanged: o.filesChanged, commands: local.commands, ...(ctx.alreadyFailing?.length ? { alreadyFailing: ctx.alreadyFailing } : {}), verdicts: local.verdicts, ...(local.unverified ? { unverified: local.unverified } : {}), ...this.notesOf(ctx, local.docs, o.filesChanged), ...(ctx.accountable?.length ? { accountable: ctx.accountable } : {}), ...(ctx.beyond?.length ? { beyond: ctx.beyond.filter((b) => b.files.some((f) => (/^([^:]+):/.exec(f)?.[1] ?? this.primaryName()) === o.repo)) } : {}), ...(ctx.proof ? { evidence: { suites: ctx.proof.suites.filter((x) => (x.repo ?? this.primaryName()) === o.repo), prepared: ctx.proof.prepared, artifacts: ctx.proof.artifacts.filter((x) => (x.repo ?? this.primaryName()) === o.repo) } } : {}) },
      });
    }
    const done = await deliverMany({ ui, sidecar, storagePath, trace, runId: ctx.runId, pushApproval, unverifiedGoes: this.deps.autonomy?.flow?.() === true, protectedBranches: this.deps.settings().protectedBranches, publish }, deliveries);
    if (done.kind === 'revise') return { revise: done.instructions };
    if (done.kind === 'delivered') {
      const withUrls = repos.map((o) => {
        const d = done.results.find((x) => x.repo === o.repo);
        return d ? { ...o, prUrl: d.prUrl, reused: d.reused } : o;
      });
      const first = withUrls.find((o) => o.prUrl) ?? withUrls[0]!;
      await this.keepProof(ctx, key, local, withUrls.map((o) => o.prUrl).filter(Boolean).join(', ') || undefined);
      return { kind: 'delivered', branch: local.branch, sha: local.sha, message: local.message, filesChanged: local.filesChanged, commands: local.commands, ...(ctx.alreadyFailing?.length ? { alreadyFailing: ctx.alreadyFailing } : {}), verdicts: local.verdicts, retries: local.retries, prUrl: first.prUrl ?? '', reused: first.reused ?? false, repos: withUrls, ...(done.notPushed ? { notPushed: done.notPushed } : {}), ...(done.noPr ? { noPr: done.noPr } : {}), ...(local.docs ? { docs: local.docs } : {}), ...(local.unverified ? { unverified: local.unverified } : {}) };
    }
    if (done.kind === 'not_delivered') return { ...local, notDelivered: done.reason };
    return { kind: 'delivery_failed', step: done.step, branch: local.branch, sha: local.sha, filesChanged: local.filesChanged, detail: done.detail, pushed: done.pushed, repos, ...(done.incidentReport ? { incidentReport: done.incidentReport } : {}) };
  }
}
