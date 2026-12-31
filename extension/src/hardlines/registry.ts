//

/** A place that must contain `call` (a literal piece of code, comments excluded): the enforcement call site. Path is posix, relative to `extension/src`. */
export interface EnforcementSite {
  file: string;
  call: string;
}

interface HardlineBase {
  /** Stable id: what `jobs.rules.warn` lists, what the trace and the counter name. */
  id: string;
  /** Plain words, for the person (Settings, the trace). */
  description: string;
  /** The file(s), relative to `extension/src` (or the repo root for the Rust side), that own the hardline: the gate itself, not its callers. */
  owners: readonly string[];
  /** The enforcing function, class or constant. */
  symbol: string;
  /** Every place the enforcement is called from (the test fails when a call is removed). */
  sites: readonly EnforcementSite[];
}

export interface FloorHardline extends HardlineBase {
  kind: 'floor';
  /** No setting reaches a floor item. */
  mode: 'always';
}

export interface RuleHardline extends HardlineBase {
  kind: 'rule';
  /** What it is without a setting. */
  mode: 'enforce';
}

export type Hardline = FloorHardline | RuleHardline;

/** `name(`. Built, not typed, so that this DESCRIPTION of the marker's call sites is not itself read as a marked writer by budget/spendHardline.test.ts (it greps for the call text). */
const callOf = (name: string): string => name + "(";

export const FLOOR_IDS = ['secrets-stay-local', 'no-force-or-protected-push', 'provenance-marker', 'kill-switch', 'spend-never-outward'] as const;
export type FloorId = (typeof FLOOR_IDS)[number];

export const RULE_IDS = ['consent-before-jira-write', 'autonomy-never-automated', 'po-write-needs-po-mode', 'close-in-flight-safeguard', 'prod-always-to-person', 'itsm-only-in-development', 'aws-allow-list', 'missing-imports', 'itsm-create-asks', 'no-foreign-code-exec', 'terminal-guard-hook', 'plan-checks', 'workflow-change-asks', 'destructive-db-change-asks'] as const;
export type RuleId = (typeof RULE_IDS)[number];

export const HARDLINES: readonly Hardline[] = [
  // ---- the floor: exactly five -------------------------------------------------------------------------------------------------------------------------------
  {
    id: 'secrets-stay-local',
    kind: 'floor',
    mode: 'always',
    description: 'Secrets and company data never leave the machine: a probable secret in a prompt or a diff stops the model call, and reports are sanitised.',
    owners: ['devagent/pipeline/selfReview.ts', 'devagent/engine.ts', 'jobs-guard/src/secrets.rs'],
    symbol: 'createSelfReviewer (scan before ask); review/scanSecrets in the sidecar (jobs-guard secrets.rs)',
    sites: [
      { file: 'devagent/pipeline/selfReview.ts', call: 'deps.scan(' },
      { file: 'devagent/pipeline/host.ts', call: 'review/scanSecrets' },
      { file: 'devagent/engine.ts', call: 'review/scanSecrets' },
      { file: 'runner/call.ts', call: 'ports.scan(' },
      { file: 'runner/session.ts', call: 'ports.scan(' },
    ],
  },
  {
    id: 'no-force-or-protected-push',
    kind: 'floor',
    mode: 'always',
    description: 'No force push, and no push to the default branch or a protected branch.',
    owners: ['devagent/pipeline/gitOps.ts', 'devagent/pipeline/branchGuard.ts', 'live/allowList.ts'],
    symbol: 'PipelineGit.push + protectedBy (branchGuard.ts); pipelineGitRefusal (the one push shape); allowList refusalFor',
    sites: [
      { file: 'devagent/pipeline/gitOps.ts', call: 'protectedBy(' },
      { file: 'devagent/pipeline/publish.ts', call: 'protectedBy(' },
      { file: 'live/allowList.ts', call: 'protectedBy(' },
    ],
  },
  {
    id: 'provenance-marker',
    kind: 'floor',
    mode: 'always',
    description: 'Every J.O.B.S write to a ticket system, a pull request or ServiceNow carries the "Written by J.O.B.S" provenance marker.',
    owners: ['provenance/marker.ts'],
    symbol: 'markWrite',
    sites: [
      { file: 'jira/client.ts', call: callOf('markWrite') },
      { file: 'confluence/client.ts', call: callOf('markWrite') },
      { file: 'devagent/pipeline/publish.ts', call: callOf('markWrite') },
      { file: 'adhoc/pullRequests.ts', call: callOf('markWrite') },
    ],
  },
  {
    id: 'kill-switch',
    kind: 'floor',
    mode: 'always',
    description: 'The kill switch always works: while it is engaged no tool, no question to the person, no write and no autonomous answer goes ahead.',
    owners: ['autonomy/state.ts', 'devagent/killGate.ts', 'lmtools/core.ts'],
    symbol: 'killGate (questions); refusalFor in lmtools/core.ts (tools); setSuspended (state)',
    sites: [
      { file: 'devagent/pipeline/host.ts', call: 'killGate(' },
      { file: 'devagent/vscodeHost.ts', call: 'killGate(' },
      { file: 'autonomy/register.ts', call: 'killGate(' },
      { file: 'lmtools/core.ts', call: 'control/status' },
      { file: 'po/actions/jiraWriter.ts', call: 'gate.stopped(' },
      { file: 'runner/call.ts', call: 'ports.killed?.(' },
      { file: 'runner/session.ts', call: 'ports.killed?.(' }, // the session loop: checked at the top of every turn
    ],
  },
  {
    id: 'spend-never-outward',
    kind: 'floor',
    mode: 'always',
    description: 'What J.O.B.S spends, and what is left of the budget, is never written outward: not to a ticket, a commit message, a pull request or a comment.',
    owners: ['itsm/spendGuard.ts'],
    symbol: 'spendIn / assertNoSpend (proof: budget/spendFloor.test.ts, provenance/provenance.guard.test.ts)',
    sites: [
      { file: 'provenance/marker.ts', call: 'assertNoSpend(' },
      { file: 'devagent/pipeline/gitOps.ts', call: 'spendIn(' },
      { file: 'live/allowList.ts', call: 'spendIn(' },
      { file: 'itsm/createStory.ts', call: 'spendIn(' },
    ],
  },
  // ---- the rules: Enforce by default, Warn by choice ---------------------------------------------------------------------------------------------------------
  {
    id: 'consent-before-jira-write',
    kind: 'rule',
    mode: 'enforce',
    description: 'A Jira write by the PO actions needs the person\'s consent text for exactly what is written; without it nothing is written.',
    owners: ['po/actions/jiraWriter.ts'],
    symbol: 'JiraPoWriter.apply',
    sites: [{ file: 'po/actions/jiraWriter.ts', call: "hardlines.check('consent-before-jira-write'" }],
  },
  {
    id: 'autonomy-never-automated',
    kind: 'rule',
    mode: 'enforce',
    description: 'An autonomy switch only does its own act (create a ticket, link duplicates). Everything else (an answer, a close, another person\'s text) stays the person\'s.',
    owners: ['po/actions/jiraWriter.ts', 'po/actions/types.ts'],
    symbol: 'JiraPoWriter.apply over AUTONOMY_OPS',
    sites: [{ file: 'po/actions/jiraWriter.ts', call: "hardlines.check('autonomy-never-automated'" }],
  },
  {
    id: 'po-write-needs-po-mode',
    kind: 'rule',
    mode: 'enforce',
    description: 'A PO write is refused in Dev mode and when the mode cannot be confirmed (re-checked the instant before the write).',
    owners: ['po/actions/jiraWriter.ts'],
    symbol: 'JiraPoWriter.apply (gate.mode)',
    sites: [{ file: 'po/actions/jiraWriter.ts', call: "hardlines.check('po-write-needs-po-mode'" }],
  },
  {
    id: 'close-in-flight-safeguard',
    kind: 'rule',
    mode: 'enforce',
    description: 'A ticket is never closed or marked duplicate while its work is in flight (In Progress, a branch with commits, an open pull request, an active run); checked again at write time.',
    owners: ['po/actions/boardActions.ts', 'po/board/guard.ts'],
    symbol: 'closeTicket handler over the close guard port (makeCloseGuard)',
    sites: [{ file: 'po/actions/boardActions.ts', call: "hardlines.check('close-in-flight-safeguard'" }],
  },
  {
    id: 'prod-always-to-person',
    kind: 'rule',
    mode: 'enforce',
    description: 'An AWS change in an environment marked prod always goes to the person under Needs you, even when the checks approve.',
    owners: ['lmtools/liveGate.ts', 'lmtools/awsTools.ts'],
    symbol: 'liveDecision over LiveSubject.alwaysAsk',
    sites: [{ file: 'lmtools/liveGate.ts', call: "hardlines.check('prod-always-to-person'" }],
  },
  {
    id: 'itsm-only-in-development',
    kind: 'rule',
    mode: 'enforce',
    description: 'An ITSM write is checked against a plan, so it goes to the person unless the ticket it is for is in development (an approved plan or a Dev run).',
    owners: ['devagent/liveCheck.ts'],
    symbol: 'checkLayers (not in development: ask-human)',
    sites: [{ file: 'devagent/liveCheck.ts', call: "hardlines.check('itsm-only-in-development'" }],
  },
  {
    id: 'aws-allow-list',
    kind: 'rule',
    mode: 'enforce',
    description: 'An AWS change runs only when its operation is listed for its environment in jobs.aws.allowedWrites (empty by default: every change goes to the person). Prod can never be listed.',
    owners: ['hardlines/awsAllowList.ts', 'lmtools/liveGate.ts'],
    symbol: 'awsWriteRefusal, applied in liveDecision before the live check',
    sites: [
      { file: 'lmtools/liveGate.ts', call: "hardlines.check('aws-allow-list'" },
      { file: 'lmtools/awsTools.ts', call: 'awsWriteRefusal(' },
    ],
  },
  {
    id: 'missing-imports',
    kind: 'rule',
    mode: 'enforce',
    description: 'A change that imports a file that does not exist (relative, or through a tsconfig paths alias) stops at the Checks step with the import named; Warn lets the repository’s own checks run anyway.',
    owners: ['devagent/pipeline/imports.ts', 'devagent/pipeline/sessionChecks.ts'],
    symbol: 'missingImports (resolves ESM ./x.js to x.ts and tsconfig paths), applied before the repository’s checks',
    sites: [{ file: 'devagent/pipeline/sessionChecks.ts', call: "hardlines.check('missing-imports'" }],
  },
  {
    id: 'itsm-create-asks',
    kind: 'rule',
    mode: 'enforce',
    description: 'Creating a ServiceNow ticket (jobsItsmCreate) always asks the person first, with its own switch: it is not the prod rule, and Warn on prod-always-to-person does not remove this question.',
    owners: ['lmtools/liveGate.ts', 'lmtools/itsmTools.ts'],
    symbol: "liveDecision over LiveSubject.alwaysAsk, with alwaysAskRule 'itsm-create-asks' (set by jobsItsmCreate)",
    sites: [{ file: 'lmtools/liveGate.ts', call: "hardlines.check('itsm-create-asks'" }],
  },
  {
    id: 'no-foreign-code-exec',
    kind: 'rule',
    mode: 'enforce',
    description: "Another person's pull request code is never run on this machine: a PR-mode review session gets the repository's checks (run.checks) only on the person's own pull request or one J.O.B.S delivered, and the install and checks of the worktree are skipped for anyone else's; for them it reads GitHub CI's results instead.",
    owners: ['review/prSession.ts'],
    symbol: 'prReviewCapabilities (the session grant) and integrationEvidence (the install and the checks of the worktree), over prOwnership',
    sites: [
      { file: 'review/prSession.ts', call: "hardlines.check('no-foreign-code-exec'" },
      { file: 'review/integration.ts', call: "hardlines.check('no-foreign-code-exec'" },
    ],
  },
  {
    id: 'terminal-guard-hook',
    kind: 'rule',
    mode: 'enforce',
    description: "A terminal command that would push code, merge or approve a pull request, change AWS beyond a read (list, describe, get) or run a ServiceNow CLI is refused before it runs, by a PreToolUse hook J.O.B.S installs in your user hook folder; it holds under Allow all. Warn makes the hook ask you instead of refusing.",
    owners: ['terminalGuard/install.ts', 'extension/hooks/terminal-guard.js'],
    symbol: 'decide in hooks/terminal-guard.js (the hook); installTerminalGuard / probeTerminalGuard (install and probe); the mode comes from jobs.rules.warn at install time',
    sites: [{ file: 'terminalGuard/vscodeGuard.ts', call: "warnedRules().has('terminal-guard-hook'" }],
  },
  {
    id: 'plan-checks',
    kind: 'rule',
    mode: 'enforce',
    description: "The Planner's plan is checked in code before you see it: every file it names exists in the repository or is marked new, every item cites a criterion and every criterion is mapped to an item, every capability it declares is on the closed list, and the plan holds no code block. A refused plan is asked again once with the reasons, then stops at Needs you; Warn uses the plan anyway, with an amber line.",
    owners: ['devagent/pipeline/planContract.ts'],
    symbol: 'planChecks (the verify() of the planning contract, every finding under this id), run by runCall; existsInRoots is the repo search',
    sites: [{ file: 'runner/call.ts', call: 'hardlines.check(f.check' }],
  },
  {
    id: 'workflow-change-asks',
    kind: 'rule',
    mode: 'enforce',
    description: "A plan that changes a GitHub Actions workflow (anything under .github/workflows or .github/actions) must declare the capability repo.workflow for the sub-plan that does it: a workflow runs on CI with the repository's secrets, so it is never changed as a side effect of other work. A plan that does not is refused with the file list; Warn uses it anyway, with an amber line. At push time (the pipeline's Commit and Push question and the chat push) the consent names the workflow files and the secrets and permissions from the plan's playbook, under a guard no automatic answer passes (pushConsent.ts).",
    owners: ['devagent/pipeline/planContract.ts'],
    symbol: 'planChecks (the workflow-path check over each sub-plan\'s items and capabilities), run by runCall; the capability is repo.workflow in contract/types.ts',
    sites: [{ file: 'runner/call.ts', call: 'hardlines.check(f.check' }, { file: 'devagent/pipeline/pushConsent.ts', call: 'hardlines.check(' }],
  },
  {
    id: 'destructive-db-change-asks',
    kind: 'rule',
    mode: 'enforce',
    description: "A database migration whose plan says it loses data, or cannot be undone, is confirmed by the person at push time: it is never pushed on autonomy. The plan names it (db.migration, with its backup, reversibility and data-loss statement); the push-time consent is built with the push gate. Warn skips only that extra question, with an amber line.",
    owners: ['devagent/pipeline/planContract.ts'],
    symbol: 'destructiveMigrations (the migrations of an approved plan with data loss or no way back) and DESTRUCTIVE_DB_RULE; the push-time consent wording is pushConsent.ts (B8b M6)',
    sites: [{ file: 'devagent/pipeline/planContract.ts', call: 'DESTRUCTIVE_DB_RULE' }, { file: 'devagent/pipeline/pushConsent.ts', call: 'hardlines.check(' }],
  },
];

/**
 * STRUCTURAL hardlines (Opus ruling, 2026-11-18): enforced by how the code is built (no operation exists, a separate port, a refused parameter), so there is no
 * refusal branch to route through `hardlines.check` and Warn cannot reach them. Each names the test(s) that enforce it: `file` is relative to `extension/src`,
 * `title` is a piece of the test's title (hardlines/registry.test.ts: the file exists and holds a test with that title).
 */
export interface StructuralHardline {
  id: string;
  kind: 'structural';
  description: string;
  /** The test(s) that enforce it. */
  tests: readonly { file: string; title: string }[];
}

export const STRUCTURAL_IDS = ['intent-human-only', 'never-merge', 'tests-not-weakened', 'plan-territory', 'repo-create-asks'] as const;

export const STRUCTURAL_HARDLINES: readonly StructuralHardline[] = [
  {
    id: 'intent-human-only',
    kind: 'structural',
    description: "A ticket's intent (the Why) is only ever a person's: no action takes an intent parameter, no port or command writes one, and an autonomy switch never reaches it.",
    tests: [
      { file: 'po/actions/intent.test.ts', title: 'no action takes a parameter that could carry an intent' },
      { file: 'po/actions/intent.test.ts', title: "the registry's ports hold no intent port" },
      { file: 'po/actions/intent.test.ts', title: 'no command and no chat tool is built over the intent' },
    ],
  },
  {
    id: 'never-merge',
    kind: 'structural',
    description: "J.O.B.S never merges a pull request: only the person's own click on Merge does, and no allow-list or approval port passes a merge.",
    tests: [
      { file: 'autonomy/approvals.test.ts', title: 'a merge is refused by the approval port in every mode' },
      { file: 'devagent/pipeline/publish.test.ts', title: 'the gh allow-list never merges' },
      { file: 'cockpit/mergeControl.test.ts', title: 'the allow-list: gh pr merge passes in ONE shape' },
    ],
  },
  {
    id: 'tests-not-weakened',
    kind: 'structural',
    description: 'A pipeline change never deletes a test file, removes a test case or an assertion, loosens one, or adds a skip or only marker without the person: the Commit and Push question lists it with a guard no mode answers, so autonomy never passes it.',
    tests: [
      { file: 'devagent/pipeline/testWeakening.test.ts', title: 'a change that deletes a test file is refused' },
      { file: 'devagent/pipeline/testWeakening.test.ts', title: 'a change that deletes or weakens a test is refused for autonomy' },
      { file: 'devagent/pipeline/postCommit.test.ts', title: 'an automatic yes is refused and nothing is committed' },
    ],
  },
  {
    id: 'plan-territory',
    kind: 'structural',
    description: "A writer or session gets ONLY its sub-plan's toolset (the tools the plan's declared capabilities resolve to, computed by code). A tool call outside it is refused in code and recorded; a sub-plan with no resolved toolset has none. There is no refusal branch to route through the rule check, so Warn cannot reach it.",
    tests: [
      { file: 'devagent/conductor/conductor.test.ts', title: 'a tool outside the sub-plan toolset is refused in code and recorded' },
      { file: 'devagent/conductor/conductor.test.ts', title: 'the conductor hands each sub-plan ONLY its own territory' },
    ],
  },
  {
    id: 'repo-create-asks',
    kind: 'structural',
    description: "Creating a repository (jobs_provisionRepo) ALWAYS asks the person first: one approval tied to a hash of the spec plus the owner and name as read. A changed spec, or a repository that appeared since the read, asks again. Autonomous mode, the skip.* switches and jobs.rules.warn never answer it: there is no Warn for it, and a warn value naming it is ignored with an amber line. Private unless the plan said otherwise and the person confirmed. An existing repository is completed ONLY when J.O.B.S created it for this ticket or run (its description carries the marker); otherwise the run refuses and nothing is changed.",
    tests: [
      { file: 'provision/provision.test.ts', title: '(f) autonomy cannot approve' },
      { file: 'provision/r0.test.ts', title: 'a warn value naming repo-create-asks is ignored' },
      { file: 'provision/r0.test.ts', title: 'a foreign existing repo is refused' },
    ],
  },
];

export const isStructuralId = (id: string): boolean => (STRUCTURAL_IDS as readonly string[]).includes(id);

export const hardlineById = (id: string): Hardline | undefined => HARDLINES.find((h) => h.id === id);
export const isFloorId = (id: string): boolean => (FLOOR_IDS as readonly string[]).includes(id);
export const isRuleId = (id: string): boolean => (RULE_IDS as readonly string[]).includes(id);

/**
 * M4: the OWNER LIST of the operations the developer agent's code must never reach (devagent/guard.test.ts, FORBIDDEN, by the same names). An operation may appear
 * in `devagent/**` only in the file(s) named here, because that file IS the gate for it (behind its own approval and its floor checks); any other file fails the
 * recursive guard. Paths are relative to `extension/src/devagent`. The push owner holds the floor-2 checks (`protectedBy`, the one push shape).
 */
export const FORBIDDEN_OP_OWNERS: Readonly<Record<string, readonly string[]>> = {
  'git commit': ['pipeline/gitOps.ts'],
  'git push': ['pipeline/gitOps.ts'],
  'git add / staging': ['pipeline/gitOps.ts'],
  'git reset / checkout / restore / stash / revert': ['pipeline/gitOps.ts'],
  'gh pr create / review / merge': ['pipeline/publish.ts'],
  'gh issue create': [],
  'the live allow-list or its runner': ['pipeline/host.ts'],
  'markWrite / provenance writer': ['pipeline/publish.ts'],
  'Jira/Confluence write': [],
  'vscode.git extension API': [],
  'a shell': ['pipeline/checks.ts'],
};

/**
 * ALLOWANCES (B7b, Opus ruling B6 #1): a narrow EXCEPTION to a rule, not a refusal. "Enforce" (the default) means the exception is ON; Warn is not meaningful for
 * an allowance (there is no refusal to soften), so an allowance is not a rule id, is not in `jobs.rules.warn` and `hardlines.check` never sees it. Each names the
 * enforcing call site and the tests that prove both sides (the allowed act, and that everything else it sits beside is still refused).
 */
export interface AllowanceHardline {
  id: string;
  kind: 'allowance';
  description: string;
  /** The rule this is an exception to. */
  exceptionTo: RuleId;
  owners: readonly string[];
  sites: readonly EnforcementSite[];
  tests: readonly { file: string; title: string }[];
}

export const ALLOWANCE_IDS = ['dispute-story-in-dev', 'dev-action-jira-write'] as const;

export const ALLOWANCE_HARDLINES: readonly AllowanceHardline[] = [
  {
    id: 'dispute-story-in-dev',
    kind: 'allowance',
    exceptionTo: 'po-write-needs-po-mode',
    description: "In Dev mode, and only after the person's yes on the dispute card, the dispute settle path may create ONE follow-up story (createTicket) through the Jira PO writer. Every other PO write stays refused in Dev mode.",
    owners: ['po/actions/jiraWriter.ts', 'devagent/pipeline/disputePerson.ts'],
    sites: [{ file: 'po/actions/jiraWriter.ts', call: 'DISPUTE_STORY_ALLOWANCE' }],
    tests: [
      { file: 'po/actions/disputeInDev.test.ts', title: 'a dispute story is created in Dev mode after the yes' },
      { file: 'po/actions/disputeInDev.test.ts', title: 'any other PO write in Dev mode is still refused' },
    ],
  },
  {
    id: 'dev-action-jira-write',
    kind: 'allowance',
    exceptionTo: 'po-write-needs-po-mode',
    description: "In Dev mode, and only after the person's own panel click, a Developer action may write ONE Jira comment or link (jobs_jiraComment, jobs_jiraLink) from the devActions path through the Jira PO writer. Every other PO write stays refused in Dev mode, also when handed the token.",
    owners: ['po/actions/jiraWriter.ts', 'lmtools/devActionPorts.ts'],
    sites: [{ file: 'po/actions/jiraWriter.ts', call: 'DEV_ACTION_JIRA_ALLOWANCE' }, { file: 'lmtools/devActionPorts.ts', call: 'DEV_ACTION_JIRA_ALLOWANCE' }],
    tests: [
      { file: 'devagent/pipeline/devActionJiraAllowance.test.ts', title: "in Dev mode, after the click, a Jira comment and a Jira link go through" },
      { file: 'devagent/pipeline/devActionJiraAllowance.test.ts', title: 'no click: refused, nothing written' },
      { file: 'devagent/pipeline/devActionJiraAllowance.test.ts', title: 'any other PO write in Dev mode is still refused, even with the token and the click' },
    ],
  },
];

export const isAllowanceId = (id: string): boolean => (ALLOWANCE_IDS as readonly string[]).includes(id);
