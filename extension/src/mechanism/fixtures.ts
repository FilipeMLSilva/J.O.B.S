// Representative `expose/mechanism` answers for the UI harness and the tests. Shaped exactly
// like jobs-expose/src/mechanism.rs; the stage and role lists mirror the shipped definitions.

import { reconcileDevStages } from './devSteps.js';
import type { MechanismData } from './model.js';

const STAGES: MechanismData['modes'] = [
  {
    id: 'dev',
    title: 'Dev mode',
    // The pipeline steps' ids and labels come from devagent/pipeline/steps.ts (reconcileDevStages); only the role and note of each step are written here.
    stages: reconcileDevStages([
      { id: 'research', label: 'Research', role: null, note: 'From Jira; never written to. Every run works in its own git worktree on its ticket branch (next to the repo, or under jobs.pipeline.worktreeRoot), so your open folder is never switched and never needs to be clean. It fetches first and cuts the branch from the fresh origin/<default> (or reuses the run\'s worktree and fast-forwards it); no network is a warning. A branch that cannot fast-forward, or ad-hoc work that does not apply on the fresh default branch, is a Needs-you stop that names the files; nothing is merged, rebased, stashed, reset or forced. The worktree stays after a delivered run; it is removed once its pull request is merged, never with uncommitted or unpushed work or while a window has it open (jobs.pipeline.cleanupWorktrees). No model call. In a NEW worktree the repo\'s own install command always runs: the repo profile\'s install:, else the lockfile (npm ci, pnpm install --frozen-lockfile, yarn install --immutable, bun install --frozen-lockfile); no lockfile means none. Its output tail goes in the trace; a failure stops the run with a breakage report. Tunables: install.timeoutMs. No model call. Background for the ticket, read before the model is asked: Jira comments, linked issues, sub-tasks and attachments, the ticket archive and the docs index (the Review dispatch also gets the criteria). Everything fetched is untrusted data: secret-scanned, injection-labelled, fenced and capped, never an instruction. Archive and docs return nothing under their relevance floor. Tunables: research.timeoutMs, research.dev.totalMaxChars, research.refine.totalMaxChars, research.review.totalMaxChars, research.perSourceMaxChars, research.archive.minTermPct, research.docs.minScore.' },
      { id: 'planning', label: 'Planning', role: null, note: 'A written plan (the files, the approach, which criterion each part serves, the risks and the test plan) from the plan model: Opus, probed like every role, with a fallback to Sonnet and a logged note when it is not listed. You approve it: Yes, Answer in chat (the planner revises it), or No. Skippable with jobs.autonomous.skip.planning (Planning still runs). No code is written or edited here.' },
      { id: 'development', label: 'Development', role: 'dev-agent', note: 'The developer agent (Sonnet) edits the run\'s own worktree, following the approved plan and the candidate files. Nothing is committed: the worktree holds the uncommitted work from here to Commit and Push, and every fix round edits it.' },
      { id: 'self-review', label: 'Self-Review', role: null, note: 'J.O.B.S checks its own change before you see it: the plan model (Opus, with a fallback to Sonnet and a note) reads the diff against the approved plan and every acceptance criterion and answers with findings (blocking or minor). Blocking findings go back to Development, at most 2 reviews per change; what is still open, the minor findings and the criteria met are shown on the Validation question. If the review cannot run, it says so there and the run goes on. Always runs; asks nothing.' },
      { id: 'tests', label: 'Tests', role: 'dev-agent', note: 'The developer agent writes or updates automated tests so every acceptance criterion is covered, in the repository\'s own test setup. Nothing is asked. Then the Testing agent (its own slot: your agent file and model, or J.O.B.S Testing) proves what the suites did not: it proposes commands (a local Docker sandbox, read-only calls to localhost), J.O.B.S runs the ones its policy allows in the worktree, and it judges their output; what it cannot test is left for you, with the steps.' },
      { id: 'checks', label: 'Checks', role: null, note: 'The repo\'s lint and typecheck, every test suite it has, and the criteria checker (a verdict per criterion, read against the real files). A failure goes back to Development for a bounded number of fix rounds. 2.5.6: the step ends with the acceptance criteria as a checklist (Validation folded in): each ticked where the tests or the Testing agent proved it; you tick the rest, test it by hand in a terminal opened on the worktree, or proceed anyway on your account (named in the PR). With jobs.autonomous.skip.validation on, an agent weighs what was not proven and asks you unless the tests that ran suffice.' },
      { id: 'docs', label: 'Documentation', role: null, note: 'Mandatory where the repository has a documentation structure (J.O.B.S\'s docs/generated/, or its own docs folder mirroring the sources, adopted as it is), right before the commit: the documents of the files the branch touched. A file whose document already carries its source\'s hash is not re-documented; new documents come from the docs generator, existing ones of an adopted folder are updated in their own structure (docs-update). The cost is quoted first (one plan per file) and asked once as \'Update docs for N touched files (~N model requests)?\'. The documents are secret-scanned and go out in the ONE commit of Commit and Push; nothing changed means no change and no cost. Declined or not written, nothing is pushed and no pull request opens: Resume asks again. A repository with no structure gets no document piecemeal; a documentation ticket is suggested, whose run documents the whole repository. Tunables: docs.maxFiles.' },
      { id: 'commit-push', label: 'Commit & Push', role: null, note: 'ONE question for every repo: Commit and push N files in R repos? The commit runs each repository\'s own hooks (never bypassed; a hook that rejects goes back to Development), then each branch is pushed (pre-push hooks run, nothing is forced). Skippable with jobs.autonomous.skip.commitPush.' },
      { id: 'pr', label: 'PR', role: null, note: 'Opens the pull request (or reuses the open one for the branch), then moves the Jira ticket to In Review. Asked first; skippable with jobs.autonomous.skip.pr. Merge is never part of the run: only your own click merges.' },
      { id: 'refine', label: 'Refine the ticket', role: 'dev-refine', note: 'One model call.' },
      { id: 'review', label: 'Review draft', role: 'review-draft', note: 'A draft; nothing is posted without approval.' },
      { id: 'recheck', label: 'Viewer: Re-check a PR', role: 'recheck', note: 'A verdict per earlier comment; a draft, posted only through the approval port.' },
      { id: 'assign-start', label: 'Viewer: Assign to me and start', role: null, note: 'One Jira write (assign, then the mapped In Progress transition) behind the approval port; unknown transitions ask once.' },
      { id: 'promote', label: 'Viewer: promote ad-hoc work to a ticket', role: 'ticket-match', note: 'Key in the branch or commits, then a Jira keyword search; a model ranks only when you ask.' },
      { id: 'ticket-draft', label: 'Viewer: draft a ticket (PO hand-off)', role: 'ticket-draft', note: 'The one PO-mode write, behind the approval port; it waits first while a decision is pending, then returns to Dev.' },
      { id: 'notify', label: 'Notifications: toast, bell, quick actions', role: null, note: 'Every Inbox event raises a toast that never blocks a run; the bell keeps the history; a quick action runs in the background and ends in a draft that asks before posting.' },
    ]),
  },
  {
    id: 'po',
    title: 'PO mode',
    stages: [
      { id: 'check', label: 'Check the story', role: 'story-propose', note: 'Gaps and edge cases; each answer re-verified in code.' },
      { id: 'create', label: 'Create a story', role: 'story-create', note: 'Given/When/Then from a raw idea.' },
      { id: 'backlog-refine', label: 'Refine a new backlog ticket first', role: 'story-propose', note: 'A new backlog ticket raises a toast; Refine waits for running work, runs this check in PO mode and keeps the ambiguities against the ticket. Start development warns when some are open.' },
    ],
  },
  {
    id: 'other',
    title: 'Everywhere else',
    stages: [
      { id: 'docs', label: 'Generate docs', role: 'docs-generate', note: 'Technical and non-technical sections.' },
      { id: 'docs-update', label: 'Update an adopted document', role: 'docs-update', note: 'A repository\'s own documentation, kept up to date in its own structure when its source changes.' },
      { id: 'chat', label: '@jobs chat', role: 'chat-system', note: 'The chat participant\'s framing.' },
      { id: 'summaries', label: 'Inbox and notification summaries', role: 'event-summary', note: 'The summarize model, one small request per poll with news; the deterministic template on any failure.' },
      { id: 'merge-comment', label: 'Jira: the note on a merged ticket', role: 'merge-comment', note: 'The summarize model drafts 2-3 plain sentences for non-developers; you approve it first. A fixed plain sentence on any failure or when the draft has code words.' },
      { id: 'acc-deduce', label: 'Tickets: propose acceptance criteria', role: 'acc-deduce', note: 'Only when you ask, and only for a ticket with none written down: the summarize model proposes them, shown as a proposal. The field, the description heading and a checklist are read first, with no model.' },
      { id: 'double-check', label: 'Tickets: double-check before starting', role: 'double-check', note: 'One short pass: the PO story checker\'s questions, a light look at the code, then this prompt. Never writes to Jira without asking, never blocks; the rules alone answer if the model cannot.' },
      { id: 'setup-propose', label: 'Wizard: propose the setup', role: 'setup-propose', note: 'Inspection finds the candidates first (gh hosts, git remotes, the Jira address); the light model only picks between them and phrases the summary. Nothing is applied before one confirm.' },
      { id: 'prescreen', label: 'Viewer: was my comment addressed? (pre-screen)', role: 'addressed-check', note: 'The light model, before a Re-check; the deterministic file check on any failure. A draft only.' },
      { id: 'context-template', label: 'Chat: what survives a compaction', role: 'context-template', note: 'The fixed template put back in front of an item\'s chat after a reload or a compaction. Every item has its own chat and its own copy.' },
      { id: 'context-summary', label: 'Chat: rolling summary (compaction)', role: 'context-summary', note: 'The summarize model folds the long chat when you confirm; a mechanical summary on any failure. Never mid-task.' },
      { id: 'topic-tiebreak', label: 'Chat: did the work leave this item? (tie-breaker)', role: 'topic-tiebreak', note: 'The light model, only when the deterministic signals cannot tell; it feeds a compaction proposal.' },
      { id: 'handoff-brief', label: 'Handoff: the brief a role agent receives', role: 'handoff-brief', note: 'Goal, inputs, constraints, milestones, report shape and size cap. A fresh handoff for the same role and ticket is resumed.' },
      { id: 'handoff-report', label: 'Handoff: the report a role agent returns', role: 'handoff-report', note: 'A short entry in the chat that handed the work over; the full transcript stays on disk, linked from it.' },
      { id: 'wizard', label: 'Wizard probe', role: 'wizard-probe', note: 'Proves Copilot is reachable.' },
    ],
  },
];

const ROLE_IDS = ['dev-refine', 'review-draft', 'story-propose', 'story-create', 'dev-agent', 'docs-generate', 'docs-update', 'recheck', 'ticket-match', 'event-summary', 'merge-comment', 'acc-deduce', 'double-check', 'setup-propose', 'addressed-check', 'ticket-draft', 'chat-system', 'context-template', 'context-summary', 'handoff-brief', 'handoff-report', 'topic-tiebreak', 'wizard-probe'];

function roles(state: (id: string) => MechanismData['roles'][number]['state'], model: (id: string) => string): MechanismData['roles'] {
  return ROLE_IDS.map((id) => ({
    id,
    title: id,
    purpose: '',
    file: `prompts/${id}.prompt.md`,
    model: model(id),
    state: state(id),
    problem: state(id) === 'fell-back' ? 'required placeholder(s) missing from the body: {{CONTEXT}}; the built-in prompt is used' : null,
  }));
}

/** Contained mode: the built-in definitions, read-only. */
export const BUILT_IN_MECHANISM: MechanismData = {
  exposed: false,
  root: null,
  modes: STAGES,
  roles: roles(() => 'built-in', () => 'your pick'),
  agents: ['dev', 'po', 'reviewer', 'docs', 'viewer'].map((role) => ({ role, file: `agents/${role}.agent.md`, state: 'built-in' as const, problem: null })),
  repos: [],
  defaultRepo: null,
  fellBack: [],
  editedCount: 0,
};

/** Exposed: one prompt edited, one model pinned, one prompt that failed validation, one local repo. */
export const EXPOSED_MECHANISM: MechanismData = {
  exposed: true,
  root: '~/.copilot/jobs',
  modes: STAGES,
  roles: roles(
    (id) => (id === 'dev-refine' || id === 'story-create' ? 'edited' : id === 'chat-system' ? 'fell-back' : 'default'),
    (id) => (id === 'dev-refine' ? 'claude-sonnet' : 'your pick'),
  ),
  agents: [
    { role: 'dev', file: 'agents/dev.agent.md', state: 'edited', problem: null },
    { role: 'po', file: 'agents/po.agent.md', state: 'default', problem: null },
    { role: 'reviewer', file: 'agents/reviewer.agent.md', state: 'default', problem: null },
    { role: 'docs', file: 'agents/docs.agent.md', state: 'default', problem: null },
    { role: 'viewer', file: 'agents/viewer.agent.md', state: 'default', problem: null },
  ],
  repos: [
    { name: 'acme/api', profile: 'repos/acme__api.md', agent: 'agents/dev.agent.md', model: 'your pick', codeDestination: 'coding-agent' },
    { name: 'acme/web', profile: 'repos/acme__web.md', agent: 'agents/dev.agent.md', model: 'gpt-x', codeDestination: 'local' },
    { name: 'acme/legacy', profile: null, agent: 'agents/dev.agent.md', model: 'your pick', codeDestination: 'coding-agent' },
  ],
  defaultRepo: 'acme/api',
  fellBack: [{ file: 'prompts/chat-system.prompt.md', problem: 'required placeholder(s) missing from the body: {{CONTEXT}}; the built-in prompt is used' }],
  editedCount: 3,
};
