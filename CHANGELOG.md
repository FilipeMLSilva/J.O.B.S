# Changelog

All notable changes to J.O.B.S are recorded here. Versions follow Major.Minor.Patch.

## 2.6.0 — 2027-01-01

Flow: you supervise, J.O.B.S carries the work. And what it does by itself is now a flow you can see and change.

### At a glance
- New mode: **Flow**, beside Dev and PO. It opens once all eight autonomy switches are on.
- New autonomy switch: **Reviews**. J.O.B.S reviews the pull requests that wait for you and posts its verdict without asking. You are needed only when the two sides go round in circles.
- New: **flows**. Blocks on a canvas, with lines between them: what starts it, conditions, the work, and what you are told. Your automations become flows by themselves, with the same work and the same switch.
- New: **Development, Review, Address comments and Refinement** are flows too. Their steps stay as they are; change an agent or a model, add steps before or after, or make a copy and change everything.
- New: **J.O.B.S Flow**, an agent in the chat. Say what should happen by itself; it draws the change on the canvas and you keep it or discard it.
- New: **one pace for every request**. GitHub, Jira, Confluence, ServiceNow and the models are asked through one queue that stays below their limits. When one of them says "slow down", the work waits and goes on by itself.
- New settings: `jobs.flow.on`, `jobs.flow.atOnce` (3), `jobs.flow.withPeople` (8), `jobs.flow.unassigned`, `jobs.flows.background`.
- What it costs: the background process uses no model, and what comes next is decided by rules. Where J.O.B.S would have asked you something it can find out, such as which repository a ticket changes, one short model call answers.

### Flow mode
- No Start button. A ticket that is ready is taken, developed, reviewed and brought to its pull request; the next one follows.
- It stops for you in four cases only: what cannot be undone or only you know, an access that is missing, three tries that failed, and the merge. One ticket that waits does not hold the others.
- What it decides by itself is listed, each with its reason and a way to change it.
- It never merges. The merge is always your click.
- It reviews the pull requests of others that wait for your review, two at a time, once their checks pass. Yours are still approved by someone else: GitHub does not let an author approve.
- After three rounds without agreement, on your pull request or theirs, it stops and asks you. A review that ends without a verdict is yours too.
- It takes no new ticket while eight of your pull requests wait for people.
- The work is shown flow by flow. Every ticket has its line, the step it is in, since when, and what it cost; the next tickets stand below with the reason they come next.

### Flows
- Start a flow with a J.O.B.S tag, a change on the board, a time, or your hand. **If** and **Split** go by title, label, type, priority, status, who has it, repository or tag: "title contains [SPIKE]", "priority is Low and assigned to nobody".
- **Run one by hand**: right-click a ticket and choose **Run a flow**, or press **Run it now** on a flow and choose the ticket. Only what meets the conditions of the flow is offered, and they are looked at again at the click. It goes before the new tickets, within the same number at a time, and it never merges.
- Your flows choose first, from the top of the list down. What none of them takes goes to the basic ones. The page shows what happens at each tag.
- Any flow can be a block in another one. Drag blocks, pull a line from one to the next, right-click for the rest, undo with Ctrl+Z.
- Ready-made ones to start with, and **Learn by doing**: four steps on a flow of your own. Every flow arrives switched off.
- **Try it** runs a flow on what is there now. It reads for real, and writes, spends and tells nothing.
- Switching one on shows what it may do, in words, and asks. Change what it does, and the version that works goes on until you use the new one.
- A flow can post a review you approved, comment, assign, label, flag or move a ticket, and start a development. A text you approve is the text that goes out: when it changes, you are asked again.
- A write that was cut off is never repeated blindly. J.O.B.S looks whether it happened, and asks when it cannot tell.
- Export a flow as a file and bring one in. What comes in is shown before it is added, and arrives switched off.
- Flows go on while the PC is on and you are signed in, also with VS Code closed (`jobs.flows.background`). Two windows never run the same one twice.

### Development, Review, Address comments and Refinement
- The four basic flows always work: their own steps cannot be taken out or moved, so there is always a way back.
- On each step, choose the agent and the model, or leave it to your settings. Add what should happen before the first step or after the last.
- Something else? **Make a copy**. There Tests, Self-Review and Docs can be left out, and a question or a notice can stand between two steps. The pull request, the line in Flow and the merge card then say what was left out. Checks always run before a commit.
- **Back to the original** and **Start again from Development** undo everything you changed.

### Comments on your pull request
- **Address comments** reads every open comment with the code it points at, what the ticket asks for and what you decided before. Then it weighs each one: is it right, is the change needed, was the same thing missed elsewhere?
- Each comment gets a change or an answer with the reason. A plan that does not say why, or which files were looked at, is refused before anything changes.
- When no comment needs a change, nothing is pushed and the answers go out by themselves. Who asked for changes is asked to look again once the checks pass.

### The checklist in Jira
- When a ticket is moved to Done, J.O.B.S ticks the acceptance criteria it has proof for. It never takes a tick off, and a checklist it cannot write does not hold up the move.

### J.O.B.S Flow in the chat
- **Ask J.O.B.S Flow** opens its chat. It reads your flows, the blocks there are, and how the last runs went, so it can also say why a flow did not take a ticket.
- It proposes, you decide: what is new is marked on the canvas until you press **Keep it**. It never switches a flow on, never runs one and never merges. A new flow arrives switched off.

### One pace for every request
- All windows, flows, chats and background work on this PC share one budget for each service, kept below the limit the service allows. Work in the background leaves the last tenth of a limit for what you click yourself.
- "Slow down" from a service is a wait, not a failure: nothing is refused, no try is used up, and no flow ends because of it. The Work page says who asked and when it goes on.
- More tickets than a flow may run side by side, or in an hour, wait their turn and are kept on this PC. None is dropped.

### Changed
- Changed: autonomous mode has eight switches, and is on when all eight are. With the seven of before on, it shows "7 of 8" and still asks before it posts a review, until you turn **Reviews** on.
- Changed: a resumed run no longer pays again for a criteria check it already passed on the same change, and it keeps the criteria it had proposed.
- Changed: the AWS account of a profile is asked again right before every change, and after five minutes for a read.
- Changed: Mark as Ready says so when the ticket moved but its refinement label could not be taken off.
- Changed: a new ticket whose team could not be looked up says it; a name two teams share asks for the id.
- Changed: the Proof section of a pull request uses words, no icons. Two chats never check or send the same folder at the same time.
- Changed: a transition J.O.B.S reads from the board is read again each time; only one you choose is remembered.
- Changed: going back to an earlier step waits two minutes at most for a tool that holds the ticket, then says which one.
- Changed: with several Confluence sites, a page in a space no project names is refused with the way out, never created on a guessed site.
- Changed: a question left on a cockpit you moved away from says so once, with a way back.
- Changed: a chat push that no job matches always asks, and the card says that no plan was recorded.
- Changed: after a merge, the card says when the ticket still has another pull request open.

### Fixed
- Fixed: an automation runs once, however many VS Code windows are open. When that cannot be checked it says so, and only that automation is held back.
- Fixed: with two windows open, the same chat turns were charged to a ticket twice.
- Fixed: "Do not touch ci.yml" in a plan counted as leave to change that workflow. It no longer does.
- Fixed: text a person adds under the description J.O.B.S wrote on a pull request stays when the description is renewed.
- Fixed: a criterion met only by handing its work to the product owner was published as "Met, by the tests and the code". It now says "Handed over, not built here".
- Fixed: a secret written in a Jira ticket no longer reaches the model or the decision log. The decision log no longer grows without end.
- Fixed: a Jira or Confluence token without an instance's name never goes to another site while the primary one is unknown.
- Fixed: a merged branch is not deleted when a commit was made on it after its pull request was checked.
- Fixed: a branch whose pull request was closed without a merge is deleted only when that pull request holds its commits. Before, a branch already deleted on GitHub could still look safe there.
- Fixed: every model call counts for the ticket it was made for. The calls made by the background process counted for none, so a ticket's credit cap and its Stop did not reach them, and the Token Report listed them apart.
- Fixed: a chat you set back to Manual stays on Manual. A window reload moved it to Allow all again.
- Fixed: an action on several rows reports each row by its own answer, not by what something else said meanwhile.
- Fixed: a sign-in reads the page only when it is still on the service's own site.
- Fixed: what you type in a draft is saved in that draft, also when the chat opens another ticket in the same moment.
- Fixed: a failed read is no longer taken for an answer (Jira's team field, a repository's state, the recorded decisions).
- Fixed: signing in to a ServiceNow address with a port.
- Fixed: a click in the cockpit is never lost when the page redraws between the press and the release (the bell, the Autonomous chip, a row of the queue).
- Fixed: Ctrl+K sometimes opened the cockpit without putting the cursor in the command box.
- Fixed: two askers in the same moment (the chat and the cockpit) no longer make two tickets from one piece of ad-hoc work.
- Fixed: a ServiceNow or portal sign-in that worked and is refused again opens no tab after tab; it waits for you. A late refusal of the old session no longer throws the new one away.
- Fixed: only VS Code's own browser tools are used to read a sign-in page, never another extension's with a similar name.
- Fixed: in the Setup Wizard, a button you press with the keyboard gets the focus back when its work ends. It went to the top of the page.
- Fixed: in PO mode, a ticket or a draft opens at its top. It kept the position of the page before, so its title could be out of sight. Going back to a board finds it where you left it.
- Fixed: in a narrow window (the side bar), a watched board showed its first stages only, with no way to reach the others, and could draw a card under the wrong stage. It keeps every stage and scrolls sideways.
- Fixed: in a narrow window, "New ticket" on the Boards page was cut off at the edge.
- Fixed: in the What's left panel, the dot of each line stands beside its words, not above them, and the pills line up on the right.
- Fixed: overruling a research finding asked about its internal id. It names the finding, and says whether the Refine by Devs tag is added. "Back" from a draft or a batch has the name of the page it goes to.
- Fixed: in the two question windows, an editor shortcut such as Ctrl+1 answered the question, and a key held down could answer the next one too. The key for "Other" no longer types itself into the box.
- Fixed: "Pause record" only wrote a mark and went on recording files, commits and terminal commands. Paused, nothing is recorded now, in any window, also after a restart, until you resume it.

### Tests
- Tests: 53 checks no longer depend on how the code is spelled. 22 new cases, each seen to fail on the old code.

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
