# Known limitations — read before the first real ticket

The lab suite is green (golden tickets 12 of 12, plus the unit, property and
fixture tests), and that proves the parts. It does not prove the machine:
J.O.B.S was built at home with fakes standing in for Jira, GitHub and Copilot,
and the items below are what that could not settle. Each says what is unproven
and the action that settles it. Ranked most important first.

For a future AI: development stays in the lab. Findings from work come back by
hand (the user, or a breakage report); the fix is built in the lab, then
re-packaged. Do not edit the installed extension.

## 1. The real Dev path has only run against fakes

`J.O.B.S: Run ticket` reads a Jira ticket through the Atlassian MCP, hands it
to the Copilot coding agent with `gh`, and checks the resulting PR against git.
Every step is written from what an earlier internal tool proved, not from a run at work.
Three shapes are assumed and unverified:

- **Real Jira MCP shapes.** `jira_get_issue` is expected to answer `tools/call`
  with the summary, description and labels. The inbox expects `jira_search`
  with a `jql` argument returning `issues`; story writes expect
  `jira_create_issue` (`project_key`, `issue_type`) and `jira_update_issue`
  (`issue_key`, `fields`); the worklog expects `jira_add_worklog` (`issue_key`,
  `time_spent`, `comment`, `started`). The wizard's proofs do not exercise the
  real handshake.
- **`gh issue create --assignee @copilot`.** Needs a `gh` new enough to accept
  it. Also unverified: `gh api` branch rename, `gh pr edit` and
  `gh pr review --comment --body` being allowed by the company `gh` and GitHub
  Enterprise version.
- **The PR-link lookup.** The agent's PR is found through the issue
  (`gh issue view --json closedByPullRequestsReferences`). Unverified that the
  Copilot coding agent's PR is linked that way. If not, Run ticket cannot find
  the PR and will fail or time out.

**Action:** run one real, low-stakes ticket first and compare each answer with
what the code expects. A run with no commits must fail; check that it does.
The failing step shows in the breakage report.

## 2. Copilot inside the extension (`vscode.lm`) is unreachable from the lab

The wizard's Copilot step and every model call in PO mode go through VS Code's
language-model API, which the lab cannot reach. Whether it connects, what a
test prompt returns, and whether the global Copilot instructions file the
wizard installs is picked up are all unknown. Copilot calls report no cost, so
spend is counted in requests and characters only.

**Action:** wizard steps 2 and 3 at work, first thing.

## 3. The combined P3 score has not been measured with Copilot

The PO story checker (P1) is measured: 100% precision when it flags, 77% of
issues caught on its own. The Copilot review pass on top (P3) is built, but its
combined score has never been measured against real Copilot, so there is no
number to trust or to compare against yet.

**Action:** run the PO fixtures through Copilot at work and record the combined
score.

## 4. The Mac has never been run

The `darwin-arm64` helper program was cross-built from Windows. It is unsigned
and has never executed on a Mac. Gatekeeper may block it. The package carries no
unix execute bit (the extension sets it on start; that has not been tried on a
Mac). There is no Intel Mac (`darwin-x64`) or Linux helper; the build supports
only `darwin-arm64` and `win32-x64`, and on any other machine J.O.B.S says so
instead of starting. The company Mac may forbid the workarounds by policy.

**Action:** the Mac step of the "Get started" walkthrough, then checklist
sections 1 to 3, 5 and 6.

## 5. The webviews have never been seen in a real VS Code window

The decision popup, PO question page, briefing, setup wizard, inbox and the
sidebar Pipeline view were checked by a UI harness and headless screenshots
only. Open questions: whether the bundled fonts (Manrope Light, IBM Plex Mono)
load inside a real webview, both colour themes, and the drag-resize of the two
panes. The plan, fleet, research and standup pages still use their own older
styles. The wizard still prints its state as raw JSON.

**Action:** checklist section 20, then look at every page in both themes.

## 6. Smaller open items

- The wizard's Copilot test prompt should come from the sidecar, so there is a
  single copy.
- Research and PR-review model calls are not yet capped by the context cap.
- The local decision model (C9) is off by default and was tested on a fixture
  ledger only; it has never decided a real ticket. It needs at least 73
  held-out answers per decision kind before it acts at all.
- Stop everything while waiting on a real agent (poll interval 45 s, total wait
  60 min) is untested against a real agent.
- MCP status says "not monitored"; nothing probes it yet.
- C8 is not built. Spend is a counted budget, not a cost figure.
- A same-machine update is expected to keep settings, sign-ins and data because
  they live in VS Code, not in the extension. That is how VS Code works, but it
  has not been proven here across a real version bump (there is only one
  version so far).
- Regression tests: by the user's rule they run after the human checklist, not
  before. Not yet done for this build.
- The E1 Copilot agent-mode tools (seven of them) have run only against fake
  hosts, never in real Copilot agent mode.
- `jobs_reviewDraft` leaves an approval popup waiting in "Waiting on me" after
  the draft is made. A fix is planned.
- Settings are not yet all in the setup wizard; some are still set by hand in
  VS Code settings (C12 is planned).
- Chat jobs keep the terminal, so J.O.B.S cannot block a push, a merge or an
  approval from it. It disables the plain `git push` in the job's worktree
  (J.O.B.S pushes after its checks and your yes), and it notices a merge or
  approval it did not make ("Merged/approved outside J.O.B.S"). That is
  defence in depth, not a guarantee: VS Code's terminal deny rules do not hold
  under Allow all (probed on 1.147.0), so none are written. Instead setup
  installs a terminal guard hook (a PreToolUse hook in your user hook folder,
  which VS Code consults before Allow all) that refuses `git push`,
  `gh pr merge`, `gh pr review --approve`, a merging or approving `gh api`
  call, `aws` other than list/describe/get and ServiceNow CLIs. It is NOT a
  sandbox: it reads the command line, so a command built another way (a
  script file, a downloaded program, a variable, `curl` straight to an API)
  can get past it; it needs `node` on your PATH and `chat.useHooks` on; and
  it is proven to fire only by a real chat call, so until the first terminal
  call of a chat the setup says "not yet seen firing".

## 7. 2.5.6: questions, refinement and interrupted runs

- **A chat's own `ask_user` cannot be answered from the card.** The card answers J.O.B.S questions (the pipeline's, and the ones an agent asks with
  `jobsAsk`). An agent that still asks with the option picker directly, or ends its turn on a question in plain words, makes its row Needs input
  with that question, and the card offers Open in chat to answer it there. The agents are told to ask through `jobsAsk`.
- **A plain-text question is read from the end of the chat's last answer** (its last sentence ends with "?"). A question asked in the middle of an
  answer is not one; a question older than a day on a finished item is not shown.
- **The refinement's investigation is the agent's.** The refinement pipeline tracks its stages, asks its questions and its Approve through J.O.B.S
  and posts the one comment itself; reading the code and the docs is done by the agent in the ticket's chat, the same whether it was dispatched or
  opened by the person.
- **Interrupted runs are found by their lease.** A window refreshes a lease per run every 30 seconds; a run with no lease refreshed for 90 seconds
  and nothing running it here is marked Stopped (interrupted) within a minute. Two windows whose clocks differ by more than a minute could disagree.
- **No cap means bigger model calls.** With `jobs.context.maxChars` at 0 (the default since 2.5.6), the checker and Self-Review read every changed file
  whole (up to 60 files, never lock files, snapshots or build output). A very large change costs more and can exceed a model's own window; set a
  number of characters to cap it.
- **A step confirmed done by you is green, not verified.** "Confirm them done", "Accept them as they are" and "Go on, not verified" close the step as
  yours; the pull request and the result still say what was not verified.
- **The Diff tab reads the run's worktree.** Before a pull request it lists what the worktree changed against where its branch left the default
  branch (`origin/HEAD`); a worktree that was removed shows nothing.
- **Tests run before Self-Review.** A Self-Review send-back runs the suites again on the changed code before the next review, so a run with slow
  suites (E2E) spends that time once per review round. The tests are written once per run; the writer of a fix round changes them where the fix
  needs it.
- **Automatic validation weighs, it does not prove.** With the Validation switch on, a criterion nothing proved is weighed by an agent from what ran;
  it goes on only on a clear "continue", and then the PR names it under Accountability, on the developer. Without a Testing agent it is asked.
- **The Testing agent proposes; J.O.B.S runs.** Only commands the probe policy allows run, in the run's worktree: test and lint scripts, the
  repo's `docker compose up -d`, a `jobs-*` container, read-only `curl` to localhost, logs. Never a deploy, a cloud or cluster CLI, a database
  migration, a git change, a POST, a chain, inline code (`node -e`, `python -c`), a program run directly (`node x.js`, `go run`, `dotnet ef`) or
  containers started from inside a script (nothing could tear them down), directly or through a script. At most 8 commands, 10 minutes each; it
  writes no files, so a sandbox the repo does not already describe (no compose file, no Dockerfile) cannot be built. Its "proven" counts only
  when a test proved it or one of its own probes for that criterion ran clean, and only for the change it tested.
- **Inspect & Adapt is bounded.** Up to three attempts and 16 commands per change; a served server gets at most three minutes to answer on its port,
  and a port already in use is a wall (something else would answer). The stack catalogue's strategies are offered only when their tools work
  here; the ones a missing tool blocks are named (install cfn-lint, bats, start Docker's engine) but never run.
- **Offline tools, exact shapes.** Terraform only formats, inits without a backend and validates (never plans); Helm only lints and renders a local
  chart; CDK only synthesises without lookups; SAM only validates with `--lint` (`sam local` would hand your AWS credentials to the handler).
- **Serving runs the app's own code.** A served start/dev script or a known local server form (`./mvnw spring-boot:run`, `uvicorn`, `rails server`,
  `php artisan serve`, ...) runs against whatever its configuration points at: the agent is told to serve only when that is local.
- **A chat job's checks are J.O.B.S's own, and take time.** Its "check" runs the lint and the suites Setup saved for the repository, in the worktree, before a
  push (minutes for an E2E suite; the chat waits). What the agent runs in its own terminal is not counted. The last check is kept in the window's memory: after
  a reload, the agent runs it again. A repository with nothing saved in Setup is said to have nothing to run.
- **Suites side by side share the machine.** With `tests.parallelSuites` on (default), an E2E suite and a unit suite of one repository run at once; on a
  small machine, or suites that use the same port or database, set it to 0.
- **"Test manually" is a card action.** It opens a VS Code terminal on the worktree; the chat cannot open one, so it says to use the card.
- **The testing profile is per machine.** **J.O.B.S: Scan testing** probes the tools of the machine it runs on; a colleague's level can differ. The
  shared part (the recipe, how it is checked by hand) goes into the repo's `.jobs/testing.json` only when you save it there.
- **A recipe runs in the pipeline only after its dry run passed here.** Until then the Tests step runs the suites as Setup saved them, with no
  environment step; a repo whose recipe has not passed its dry run here (not tried, or failed) is held at L1. The dry run runs in your own checkout (installs are skipped).
- **The recipe is read, not understood.** It takes the shell lines of the CI workflow (and the commands in code of a Confluence page or your
  words): a step that needs secrets, services or a matrix the workflow provides can fail here. Every command passes the check policy (one program,
  no chaining); an environment step may also boot a simulator or an emulator. Anything else is listed as left out.
- **GitHub has no API to attach files to a pull request.** The PR body lists the artifacts (name, size, SHA-256); the files themselves go to the
  Jira ticket, at the merge, after your yes (at most 10 files, 40 MB). The kept copies are in J.O.B.S storage under `proof/`.
- **A service's plan deploys it, it does not judge it.** J.O.B.S brings a service up with its compose file or Dockerfile and waits for its health
  address; what proves the criteria is an API or integration suite run against it. Without one the plan is not concrete (and a story is offered).
  A compose file that needs an external network or an env file outside the repo fails its dry run, which says why.
- **A plan earns L2 only once its dry run passed here.** Until then the repo stays at L1, whatever its files promise. (the level
  no longer locks the Validation switch; it is what the Testing agent and the card are told.)
- **The hand-validation count needs Validation to be asked.** It counts the Validations you answered yourself in a run where no E2E suite passed;
  the offer to draft the story comes once after 5, from the window where the fifth was answered.
- **The chat hand-over needs the cockpit.** A background chat stops following and asks you itself when the cockpit opens it (Check in chat, Open in
  chat). Opening it from VS Code's own chat list hands it over only when VS Code tells J.O.B.S the window took the chat.

## 8. 2.6.0: Flow and the flows

- **Flow has only run on made-up tickets.** How often it stops for you with real ones is not known yet. Begin with `jobs.flow.atOnce` at 1 if you want to watch it.
- **The steps of a development keep their order.** Each works on what the one before made. Tests, Self-Review and Documentation can be left out; questions and notices can be added. Nothing else can be put between two of them yet.
- **A flow cannot merge, close or delete anything.** There is no step for it.
- **The background process has only run on Windows.** It is written for a Mac too, and was never seen there. While a VS Code window is open the flows run on both.
- **What was missed while the PC was off runs once**, when it is on again, not once for every time that passed.
