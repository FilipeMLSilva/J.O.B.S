# Changelog

All notable changes to J.O.B.S are recorded here. Versions follow Major.Minor.Patch.

## 2.5.9 — 2026-12-31

A run that goes on. What J.O.B.S cannot check on this machine (a suite longer than the limit, a missing tool or install, tests that already fail on the base branch) no longer stops the work. It is recorded as **not verified**, said in the pull request, and the push stays your own answer.

### At a glance
- No spending limit you did not set: the daily limits and the guessed monthly one are gone by default. The settings are still there, and one you already set stays. Once your developer portal budget has been read, J.O.B.S still stops when it is used up.
- Opus plans, tests and runs Self-Review; every other step and every background job uses Sonnet. Each step's model can still be changed.
- New command: **J.O.B.S: Token Report** (tokens per ticket, step and model).
- The PO tools are offered only in PO chats, which takes about 10,000 tokens off every message of a Dev chat. The AWS and ServiceNow tools are offered only when that service is set up.
- New settings: `jobs.worktree.copyIgnored`, and `timeoutSeconds` on a suite in `jobs.checks.repos`.

### Checks that cannot run
- A check that hits its time limit, lacks its tool or lacks the project's install is "not verified", with the tool named. It is never a failing test and never sent to a writer to "fix".
- A suite whose every failing test also fails on the base branch adds no failure, and the pull request says so. Failing test names are read from Jest, Vitest, pytest, Go, node:test, TAP, Mocha, Playwright, PHPUnit, RSpec, Cargo, Gradle, .NET and Xcode output.
- "Proven by the tests" is said only when a test ran.
- An import that was already broken, sits in a comment or points at a git-ignored file no longer stops a change.

### Runs that used to stop
- A failed install, a failed documentation step, a round limit, a refused plan and a writer that errors become a warning or a question with a way on.
- A rejected push or a failed `gh pr create` asks to try again, and looks for an existing pull request first.
- Going on past a failing check is your own answer at any point; the pull request names the check that still fails.
- Branch and file names with accents, `#`, `@` or brackets work everywhere, through one rule.

### Stopping
- Stop all ends the commands J.O.B.S started, and following a run that just ended never starts a new one.
- A git command that reaches its time limit is stopped together with everything it started, and the `index.lock` it leaves is removed. A lock from another program is never touched.
- Closing the push or pull request question without answering is no longer reported as "You declined".

### The cockpit
- A click is never lost when the page redraws between the press and the release.
- Ctrl+K always puts the cursor in the command box. It sometimes only opened the cockpit.

### Writers, reviews and decisions
- Writers get the files their plan names; a malformed answer is asked again once; "already implemented" is an outcome; a review that saw no code cannot pass.
- Test weakening is caught in the loop: removed mock resets, deleted snapshots, a spec mostly rewritten.
- The decisions you make in the chat or on a card travel with the ticket, to the next plan, the review and the pull request.

### Setup, feeds and headless
- The pull request feed goes past 30; a repository whose default branch is not `main` is found; ssh aliases and partial clones are read.
- The headless runner reads `jobs.checks.repos` and settings that are objects.
- The credit ledger is shared between windows.

### Working on J.O.B.S
- `npm run test:changed` picks tests by the functions a change touches.
- The pipeline's largest file is ten: `session.ts` holds the flow, and each step has its own layer.
- `sandbox/baseline.mjs` records what every scenario costs, so a change that makes runs dearer shows.

### Documentation
- A shorter README with a real recording. The clone address in CONTRIBUTING and the links in the package now point at this repository.

## 2.5.7 — 2026-12-11

The public repository now carries J.O.B.S's own version number. The first public release was tagged 1.0.0 in its files; it was the 2.5 line, and 2.5.7 continues from there.

### Fixed
- Upgrading from an install under the previous publisher id: the hand-over of your data now runs before anything writes into the new storage folder. Previously, the start-up timing record created the folder first, so the hand-over treated the new storage as already in use and copied nothing. Your data is copied over again (never moved) and you get one message saying so.
- A notice raised while the extension was starting could stop activation with "Cannot access 'refresh' before initialization". It now goes to the notification bell like any other notice.

### Guards
- The secret detector recognises more credential shapes: `sk-` keys with hyphens, any PEM private key, JWTs, Azure and Google Cloud keys, and credentials assigned in code.
- The credential-assignment rule fires only on values that look like secrets, so ordinary settings and test fixtures are no longer reported.

### Improved
- Documentation indexing understands Zig `pub fn`, PowerShell Verb-Noun functions and OCaml module types.
- rlcd chooses its threshold on a calibration split and confirms it once on a separate evaluation split.

### Testing
- The real-window end-to-end suites run on CI runners and pass. The command-palette helper checks that the open box is the palette and holds the typed text before it picks a row, so a quick pick raised by another command can no longer take its place. Checks read a message where the product puts it (a toast, or the bell while VS Code notifications are off), and several checks assert the current behaviour.

### Documentation
- README: the J.O.B.S mark, pipeline cards for Dev and PO, icons and a social preview image.

## 1.0.0 — 2026-12-09 — first public release

- A cockpit inside VS Code for developers and product owners: one screen shows what needs you, what is running and what you are watching across Jira tickets, GitHub pull requests, ServiceNow incidents and the model budget.
- Dev mode runs a nine-step pipeline per ticket (Research, Planning, Development, Tests, Self-Review, Checks, Documentation, Commit and Push, PR), each run in its own git worktree and branch.
- PO mode drafts, refines and creates tickets, with research and readiness checks before a ticket reaches the developers.
- ITSM and Headless modes cover ServiceNow incidents and scripted, unattended workflows.
- Every write to Jira, GitHub, Confluence or ServiceNow shows its exact text and waits for your consent, and is read back afterwards to confirm what the server kept. Only your own click merges.
- A Rust sidecar holds the rules and the state and has no network; the TypeScript extension shows the cockpit and runs every model call and client, over JSON-RPC on stdio.
- GitHub Copilot is the only model it talks to. Credentials stay in VS Code SecretStorage, and nothing is uploaded to a service of ours.
- Guards scan diffs and model output for secrets and injection, run git from an allow-list, and send all outward traffic through one HTTP client.
- Released under the MIT licence.

## Earlier releases

These were released before the public repository existed. The public repository starts from the 2.5 line.

- 2.5.6 — 2026-12-07: question cards in the cockpit, the four-stage PO lifecycle, background dispatch, Jira rate-limit gates and the run journal (includes 2.5.5).
- 2.5.4 — 2026-11-29: Local Improvements. Several Jira, GitHub and Confluence instances at once; bulk actions in Dev (includes 2.5.2).
- 2.5.1 — 2026-11-24: the Agents screen, Progress tabs and agent checks (includes 2.5.0, Agent Update).
- 2.4.3 — 2026-11-17: live actions checked before they run, one in-depth review, the team behind two agents.
- 2.4.2 — 2026-11-17 and 2.4.1 — 2026-11-16: patches.
- 2.4.0 — 2026-11-16: ITSM in the cockpit, and the budget.
- 2.3.0 — 2026-11-04: PO mode, stories from nothing to Ready to develop.
- 2.2.2 — 2026-10-28: two field patches.
- 2.2.0 — 2026-10-26: notifications in the cockpit.
- 2.1.0 — 2026-10-26: every menu matches the cockpit.
- 2.0.1 — 2026-10-26: a field patch.
- 2.0.0 — 2026-10-22: one screen, Just One Built-in System.
- 1.5.0: the agent roster, a master chat that remembers, a budget in credits.
- 1.4.0 to 1.4.2: the Jira-to-PR visualizer, live Expose, one run per ticket.
- 1.3.0: push and pull request, with your approval.
- 1.2.0: a local developer that commits, and a calmer inbox.
- 1.1.0 and 1.1.1: recorded contracts, safer prompts, two windows with one helper.
- 1.0.0 and 0.1.0: the first major version, and the walking skeleton before it.
