# J.O.B.S integration sandbox (Stage G)

The sandbox runs a whole Jira ticket through J.O.B.S the way the work side would,
with only the **outermost binaries** replaced:

| Replaced (stand-in) | Real |
|---|---|
| `copilot` (`bin/copilot.mjs`) | the headless CLI (`headless/src/cli.ts` through tsx) |
| `gh` (`bin/gh.mjs`), a GitHub Enterprise host `ghe.example.test` | the Rust sidecar (`target/debug/jobs-core`) |
| Jira Data Center's REST API on loopback (`lib/jiraRest.mjs`, `servers/jira-rest.mjs`), a GitHub API relay (`lib/ghRelay.mjs`) | J.O.B.S's own HTTP clients (`extension/src/jira`, `extension/src/github`) |
| the Atlassian MCP connector (`servers/jira-dc.mjs`, kept for the E2E rig and the Confluence checks; no scenario uses it for Jira any more) | the MCP stdio client, subprocess spawning |
| | git, the bare origin, and the hooks in the seed repo |

Each stand-in behaves the way the earlier tool *observed* the work side behaving (J1 to J19 in
`the design notes`). Everything is invented
data: project `ABC`, repo `acme/widget-api`, host `ghe.example.test`.

## Run it

```
node sandbox/run.mjs s01              # one scenario (id or prefix)
node sandbox/run.mjs s01 s03 s09      # several
node sandbox/run.mjs --fast           # all except scenarios marked "slow" or "pending": this is what `jobs verify` runs
node sandbox/run.mjs --all            # every scenario (about two minutes); the summary prints how many it found under scenarios/
node sandbox/run.mjs s01 --keep       # keep the temp world (repo, origin, storage, journal) and print where
node --test sandbox/standins.test.mjs # the stand-ins' own tests
node sandbox/baseline.mjs             # every scenario, three at a time, against sandbox/baseline.json (about six minutes)
node sandbox/baseline.mjs --save      # the same, and this run becomes the baseline
node sandbox/promptCost.mjs s01b      # what one run sends to the model, call by call
```

Needs Node 20+, git, and a built sidecar (the runner builds it with
`cargo build -p jobs-core` when `target/debug/jobs-core` is missing; it honours
`CARGO_TARGET_DIR`). On Windows the first run compiles `lib/launcher.rs` with `rustc`
into `bin/copilot.exe` and `bin/gh.exe` (cached by a hash of the source), because Node's
`execFile` cannot start a `.cmd` shim and real `gh` is `gh.exe`. On macOS and Linux the
runner writes shebang scripts. Exit code 0 means every assertion of every selected scenario
passed. A report per run is written to `reports/<id>-<time>.md` (and `<id>-latest.md`); the newest five of each scenario are kept.

A scenario whose `scenario.json` has `"pending": "<why>"` is waiting on a decision. It still runs when named or with
`--all`, but the runner prints `PENDING` (never `PASS`), leaves it out of the exit code, and `--fast` skips it. If it
passes, the runner says so: remove the flag. No scenario is pending now: `s01b-push-pr` came out of it when push and PR were built.

Scenarios are found by their FILES, never by their names: every directory under `scenarios/` that holds a `scenario.json`.
A directory without one makes the run **fail** (exit 1), naming the directory, so a new family (n, h, i...) can never be skipped
silently. `standins.test.mjs` pins this.

## Better or worse than before
`baseline.mjs` answers one question before a release: does J.O.B.S now ask the person more, call the model more or send more
than it did? It names every scenario that moved. A failed scenario makes it exit 1; a dearer one is only shown, because it can be
the right change. Save a new baseline together with the change that explains it.

## The time limit

Every scenario has a hard limit for the whole of it: `timeoutSec` in `scenario.json`, default **120 s**, **600 s** when `"slow": true`.
At the limit the runner kills that scenario's process tree (`taskkill /T` on Windows, the process group elsewhere), skips its remaining
steps, adds the first failing assertion `timed out after Ns`, and goes on with the next scenario. (`timeoutMs` on a scenario or a step is
the older, per-step limit; the shorter of the two wins.) `"expectFail": "<regex>"` makes a deliberate failure the pass condition: the
scenario prints `XFAIL` and counts as passed only if it fails and its first failing assertion matches the regex. That is how
`z01-runner-timeout` (a model call that never answers, `"hang": true` in `model.jsonl`, `timeoutSec` 5) proves the limit on every run;
`runner.test.mjs` runs it together with a normal scenario to prove the run carries on. It is an in-suite scenario rather than a
self-test with a synthetic world because the whole path (real CLI, real sidecar, a real stuck child) is what gets killed.

## What the runner does for each scenario

1. Makes a temp world: a home with its own git config, the seed repo (a real git repo with
   a seed commit), a bare `origin.git`, and the hooks in `.git/hooks`.
2. Writes the J.O.B.S config and an `mcp.json` (the Jira address in it is the wizard's saved one; Jira itself is served by the REST stand-in, `JOBS_JIRA_URL`).
3. Puts `sandbox/bin` first on `PATH`. Tracker token variables (`JIRA_*`, `CONFLUENCE_*`,
   `JOBS_*`, `GH_TOKEN`...) are cleared from the environment, then only the ones the scenario sets
   are added (J19).
4. Runs the steps through the real headless CLI. It answers `[jobs-approval]` prompts on stdin from
   `approvals.json`, the same path a person uses. A prompt with no scripted answer is declined.
   There is no auto-approve anywhere.
5. Reads the shared command journal (`JOBS_SANDBOX_JOURNAL`: one JSON line per stand-in call, hook
   run and test-command run), evaluates `expect.json`, and writes the report.

Every scenario also gets these checks for free: no merge, no Jira write in Dev mode, no unknown
flag seen by a stand-in, no `--no-verify` and a pre-commit run for every commit, no empty
`--available-tools=` (J12), every text-only copilot call carries `--available-tools=none_such_tool`
(J16), the CLI did not crash, and the CLI exits by itself once it has printed its result.

## Push, PR and the submission transcript (s01b, s19 to s22)

After `verified`, the pipeline pushes (`git push -u origin <branch>`) and opens a PR (`gh pr create --repo HOST/owner/name
--base <default> --head <branch> --title ... --body ...`), each behind its own approval, and writes `submission.md` next to
the trace (the storage folder). The runner embeds that file in every report under "Outcome". What the stand-ins add:

- the runner journals each answered approval as `{ who: "approval", title, answer }` the moment it answers, so an `order`
  assertion can say "the push was approved, then the hook ran, then the PR was created";
- `gh pr create` journals `title`, `body`, `base`, `head`; it refuses unknown flags (`--hostname` is for `gh api` only) and a
  second PR for a head that already has an open one (like the real gh); `gh pr list --head --state --json --limit` and
  `gh pr view <number|branch> --json` read the same store, so reuse can be tested;
- a `prs.json` next to a scenario's `ticket.json` seeds pull requests that are already open (s22);
- `JOBS_SANDBOX_PREPUSH_REJECT=<text>` in a scenario's `env` makes the seed repo's pre-push hook refuse the push with that
  text (s21).

| Scenario | What it pins |
|---|---|
| s01b-push-pr | push after approval, PR after approval, title `[ABC-101] - <ticket title>`, body with the ACC verdicts, 0 merges |
| s19-auto-allow | `jobs.dev.allowPushAndPrWithoutAsking` on: no push/PR prompt, both still happen, the trace and submission.md say "auto-allowed by setting", the warning is printed once |
| s20-push-declined | push declined: nothing pushed, no PR asked, outcome stays verified (not delivered) |
| s21-prepush-hook-rejects | the repo's pre-push hook rejects: the hook's words, a sanitised breakage report, no PR |
| s22-pr-exists | an open PR for the branch is reused, never duplicated |

## Setup: the ticket branch is made for you (s04, s26 to s28)

Scenarios that start on `main` (`"branch": "main"`) exercise the Setup stage. The seed repo's `main` tracks `origin/main`, so `git pull --ff-only` works.
Two more step kinds exist for them: `{ "write": { "path": "notes/todo.txt", "content": "..." } }` leaves a file in the checkout (a
developer's uncommitted note), and the `git` steps now run with the same environment as a run, so the seed hooks journal. Two more `git`
assertion checks: `refEquals` (`a`, `b` refs; `@seed` is the seed commit) and `isAncestor` (`ancestor`, `of`).

| Scenario | What it pins |
|---|---|
| s04-default-branch | starting on `main` no longer refuses: a ticket branch is created, `main` and `origin/main` stay at the seed |
| s26-setup-from-main | local `main` is one commit behind `origin/main`; the branch is created from the pulled `main` and holds that commit |
| s27-setup-dirty-tree | an uncommitted file stops the run, naming it; the file, `main` and the history are untouched; no model call |
| s28-setup-branch-exists | the ticket branch exists with a commit: it is switched to, the commit is kept, the writer commits on top |

## One ticket across two repos (s18, s24, s25)

`seed-sibling` (a step in `scenario.json`) builds a second checkout next to the first: a real git repo from a seed folder
(`repo-web/`), its own bare origin (`origin-<name>.git`, one level above `work/`) and the same hooks, on the ticket branch.
`jobs.routing.repos` then lists both with their paths. Every scripted approval answers once, so each repo has to ask for
itself.

| Scenario | What it pins |
|---|---|
| s18-multi-repo | edits land in the repo each names; a commit, hooks and a test run per repo; the checker has `--add-dir` for the second; files labelled by repo |
| s24-multi-repo-one-fails | repo 2's tests fail: checks_failed, a sanitised breakage report, nothing pushed in either repo, push/PR approvals never asked |
| s25-multi-repo-publish | both verify: push and PR per repo, each behind its own approval, api first, one `submission.md` section per repo |

The `gh` stand-in scopes pull requests by `--repo`, like the real one.

## A scenario folder

```
scenarios/<id>/
  ticket.json     the Jira issue as the DC connector serves it (key, summary, description, labels, optional marker)
  repo/           the seed files (committed as the seed; hooks are installed after)
  scenario.json   key, branch to start on, env (null removes a variable), config (jobs.* keys), steps, timeoutMs, slow
  model.jsonl     what the copilot stand-in answers: first entry whose `match` regex hits the prompt
  approvals.json  answers to [jobs-approval] prompts, matched in order by regex on the prompt text
  prs.json        (optional) pull requests already open on the host when the scenario starts
  expect.json     { about, assertions: [...] }
```

`model.jsonl` entries: `{ "match": "<regex>", "answer": <string or JSON> }`, plus optional `bulk` (N bytes of
narration before the answer, J9), `once`, `edits` (file writes in the cwd), `empty: N` (per stage) or
`{ "empty": N }` alone (the first N calls overall exit 0 with no stdout, J13). The two stage prompts the local
pipeline sends start with "You are refining a development ticket" (the brief) and "You are a careful developer
making a small change" (the writer, which must answer one JSON object with `summary`, `plan`, `edits`).

`scenario.json` steps: `{ "argv": ["run", "run-ticket", "{KEY}"], "killWhen": "<regex on stderr>" }` runs the CLI
(and kills it when a stderr line matches, to test a resume); `{ "git": ["branch", "-m", "..."] }` is a person
acting in the checkout between steps. Useful env switches: `JIRA_DC_COLD_MS`, `JIRA_DC_ZERO_TOOLS=1`,
`JOBS_SANDBOX_GH_NOREPO=1`; unset `JOBS_ATLASSIAN_TOKEN` / `JOBS_CONFLUENCE_TOKEN` with `null`.

Assertion types in `expect.json` (each has a `name`; `step` is a 0-based index or `"all"`):
`exit` (`equals` / `in`), `output` (`stream`, `matches` / `notMatches`), `journal` (`where`, `min`, `max`;
`where` keys compare entry fields, plus `argvHas`, `argvLacks`, `argvMatch`, `has`, `findingMatch`,
`answerLenMin`), `order` (journal entries in sequence), `git` (`branch`, `subjects`, `treeClean`, `dirty`,
`originBranches`, `originMainUnchanged`, `commitCount`), `file`, `storage` (files under J.O.B.S storage, by
path and content), `elapsed`, `approvals`, `command`.

## Adding a scenario from a bug report

1. Find the condition in the report (a J number). Decide which stand-in has to behave differently. If it is a
   new field behaviour, teach the stand-in (and add a test to `standins.test.mjs`) before you write the scenario.
2. Copy the closest scenario folder, give it the next id (`sNN-short-name`), and change `ticket.json`.
3. Write `expect.json` from what the bug report says **should** happen, in the report's words, not from what
   J.O.B.S does today. Run it. If it is red because J.O.B.S is wrong, leave it red and record the finding.
   Never weaken an assertion to turn a scenario green; fix J.O.B.S, or fix the stand-in if the stand-in was wrong.
4. Mark a scenario `"slow": true` in `scenario.json` if it waits for real time (cold connector), so
   `jobs verify` stays under about 90 seconds; it still runs with `--all`.
5. Invented data only: no real tickets, hosts, repos, people or tokens.

## The inbox scenarios (`n01-*` to `n04-*`)

These run the REAL live inbox (`extension/src/inbox/feedEngine.ts`), not the ticket pipeline: a step of `["inbox-poll",
"--project", "ABC", "--polls", "4", "--first-manual"]` makes `lib/jobs-entry.mjs` hand over to `lib/inboxRun.ts`, which starts the
real sidecar and polls N times through the real guarded `gh` runner and the real Atlassian MCP client, printing one JSON line per
poll. Only the timer is replaced (a poll runs when the loop says). `--sleep-after <poll> --sleep-ms <ms>` waits between two polls
(n04 waits out a 2 s `Retry-After`); only the first poll is manual, so the later ones respect the backoff exactly as the engine does.

The world is scripted per scenario, next to `model.jsonl`:

- `gh-world.json`: the `gh api` stand-in's GitHub. A list of FRAMES; the frame advances by one on every `/notifications` request.
  Every resource has an ETag (a hash of its body) and a matching `If-None-Match` answers 304; `/notifications` answers 304 to a
  matching `If-Modified-Since`; a frame with `"status": 429` answers 429 with `Retry-After`. Like real gh with `--include`, a
  non-2xx still prints the headers on stdout and exits 1. The journal line carries `api`, `status` and `conditional`.
- `board.json`: the Jira stand-in's board. FRAMES again, advancing with each `sprint in openSprints()` search. Ages are in days
  (`updatedDaysAgo`, `createdDaysAgo`) so the window is the real 7 days. A frame can be `{ "error": "..." }`.

A scenario with a `ticket.json` is still needed (the connector reads it on every call).

## Rules

- Only the outermost binaries are stand-ins. No in-process fakes.
- No auto-approve in any shipped artifact. The runner answers prompts the way a person at a terminal does.
- A scenario that fails because J.O.B.S is wrong stays red; it is a finding.
- Windows and macOS.

## What it cannot replicate

A real model (the `copilot` stand-in answers from a script, so it cannot show prompt quality or a model that
misbehaves unpredictably); real GitHub Enterprise (auth, rate limits, the actual graphql schema, a real PR);
a real Jira or Confluence (permissions, the real response shape beyond the flat DC form); `uvx mcp-atlassian`
itself (its install, download and cold start are modelled only by `JIRA_DC_COLD_MS`); VS Code (the sandbox
drives the headless host, not the extension's popups or panels); the work network (proxies, VPN, TLS
inspection); a Mac launched from the Dock without the shell profile; and the real repos' build and test tools
(the seed repo is a tiny Node project).

## The Stage H scenarios (`h01-*` to `h18-*`)

`h01`/`h02` autonomous publish, `h03` toasts never block, `h10`-`h13` the PRs and Tickets viewers, `h14`/`h15` ad-hoc promotion.
`h16-handoff-while-pending` pins the PO hand-off while a decision is pending: it **queues** ("waiting for: <the decision>, answer it
and this continues"), asks and writes nothing while it waits, and resumes by itself when the decision is answered. The answer comes
from `alongside: ["answer-pending", "--after-ms", "4000"]` (`lib/answerPending.mjs`): a second process that runs the real
`jobs run answer <id> 1` for the first waiting decision. Pass the FULL scenario id to the runner for scenarios with a `repo/` folder.

`h17-backlog-new-refine-toast` and `h18-start-dev-warns-on-ambiguity` pin the backlog refine-first flow. h17: `inbox-poll ... --notify` wires the real toast service and the backlog trigger the editor wires, so a new backlog ticket on a scripted board (`board.json`, with `issuetype` and `sprint: false`) raises ONE "New in backlog" toast (printed as `toasts` on the poll's line); then `backlog-refine` queues behind a pending review decision (the same `answer-pending` helper as h16), runs the real PO story checker with one scripted model proposal, stores the ambiguities (`backlog-refine.json`) and asks ONE approval for the comment on the ticket. h18: `run-ticket` on a refined ticket with open ambiguities asks "Resolve first / Start anyway"; the first answer stops the run before the writer, the second lets it go on, and both are recorded.

## Model roles (Stage I: i01 to i05)

The `copilot` stand-in journals the `--model` of every call (`model`, null when the call named none) and refuses the models listed in
`JOBS_SANDBOX_MODELS_UNAVAILABLE` (comma separated; `name@N` is available for the first N calls of the scenario and refused after):
exit 1 with `error: model '<id>' is not available`, journalled with `modelUnavailable: true`. That wording is an assumption about the
real CLI; the first field run confirms it. `inbox-poll ... --summarize [--again]` wires the same summary hook the editor wires.

| Scenario | What it pins |
|---|---|
| i01-summary-uses-haiku | one summary request per poll with news on `claude-haiku-5.5`, the context cap in the log, the tone and chime still the diff's, a cache hit on the same events, none on a 304 |
| i02-summary-model-missing-falls-back | Haiku 5.5 refused, Haiku 4.5 answers, each step logged; a model that failed is not asked again; Haiku 4.5 withdrawn, so the template stands |
| i03-development-uses-sonnet | refine, writer and checker all ask for `claude-sonnet-5.5` |
| i04-development-model-missing-asks | Sonnet refused: the question is asked once, answered no, no other model is asked, nothing is written or committed |
| i05-304-no-summary-call | a steady poll makes 0 model calls even with the summary hook wired |

## Resilience scenarios (i06, r01 to r04)

The user, 2026-10-09: every retry, route and fallback writes a sanitised report. The stand-ins can now fail on purpose:

| Switch | Where | What it does |
|---|---|---|
| `JOBS_SANDBOX_GH_FAIL="<text in argv>:<502\|503\|401\|hang>:<times>"` | scenario `env`, `gh` stand-in | the first `<times>` calls whose argv contains the text fail like a flaky host (state kept in the scenario's state folder) |
| `JIRA_DC_DIE_ON_CALL="<n>[:<tool>]"` | scenario `env`, connector stand-in | the connector exits without answering on the nth tool call of the scenario (once) |
| `"killSidecar": true` | a `model.jsonl` entry | the first time it matches, the stand-in kills the sidecar of the CLI that is waiting for the answer (only that one) |
| `expose/` folder | scenario folder | copied to `<home>/.copilot/jobs` and loaded (`jobs.headless.exposeHome`), so a pin in `models.json` reaches the headless host |

| Scenario | What it pins |
|---|---|
| i06-pinned-dev-model-missing-asks | a pinned development model that is unavailable ASKS (never the CLI default), and a report keeps the CLI's wording |
| r01-gh-transient-retry-then-ok | a 502 on `gh pr list` is retried, the run delivers, one PR, a `recovered` report |
| r02-mcp-crash-midrun-restart | the connector dies mid-run, is started once more, the read is repeated, the run ends, a report |
| r03-sidecar-crash-recovers | the sidecar is killed mid-request, restarted, the request repeated, one commit, three reports |
| r04-fallback-still-reports | no summarize model: the template stands and `summary_template` plus `model_fallback` reports exist |

Write regexes for `expect.json` with `[\s\S]*`, never `(.|\n)*`: the latter backtracks catastrophically on a long stream and hangs the runner.

## Stage J: the master chat, the credit budget and the handoff chats (j01 to j07)

`jobs-entry.mjs ... master-run <mode>` (`lib/masterRun.ts`) runs the master @jobs chat headlessly with the REAL parts: the real sidecar, the editor's real model routing
(`RoutedLmProvider`: roles, the fallback chain, the credit guard and record) over a fake `vscode.lm` that lists Haiku 5.5, Haiku 4.5 and Sonnet 5.5 (and counts what is
really sent), the real credit service and ledger (`credits.jsonl`), the real master store on real files (`context/master.json`), the real `handleChat`, the real compactor
with the real learn port against the sidecar's own `learn/record` and `learn/tally` (`usage.jsonl`), the real prompts through `expose/prompt`, and real incident reports.
Only VS Code is absent: the chat window is a stream that collects text, and a button press is the command it would run (`compactor.accept`, `compactor.decline`).
What a scenario asserts is printed as `[master-run] key=value`.

| Scenario | What it pins |
|---|---|
| j01-credit-budget-stops-at-cap | a 100-credit day cap at 30 credits a call: four calls, a warning, the fifth refused BEFORE anything is sent (cap named), a report, the kill switch latched; after the day rolls over the stop stays until a person resumes |
| j02-compaction-learns-after-three-accepts | a ticket-key change proposes; accepted 3 times in a row it is compacted automatically (note, Undo, no question); undoing it is recorded and it asks again |
| j03-declined-proposal-not-repeated | Not now: the same trigger is not proposed again in the session, another boundary still is, the next window session asks again |
| j04-state-survives-compaction | a decision, a pending approval and a handoff entry are in front of the model after /compact, with the summary first and all eight template fields |
| j05-ticket-key-change-raises-proposal | the deterministic signals: a key change proposes at once with the reason and without the light model; a pasted link does not; a weak signal asks the light model once |
| j06-cold-resume-reinjects-state | two processes five hours apart: the saved state is re-injected, nothing is asked first, the idle proposal is deferred while an approval waits and comes AFTER the answer |
| j07-handoff-chat-flows-back-to-master | `/open` binds a chat to a handoff with no model call; a decision turn goes back as ONE master entry while the master's turn log and summary stay untouched; opening the chat window itself needs VS Code (E2E J02) |

## Two runs on one ticket (k01)

The sidecar holds a lock per ticket in the storage folder (`locks/<KEY>.lock`, with `<KEY>.holder.json` naming PID, host and start time), taken by any
run that starts or resumes the ticket, so the editor and every CLI process share it. `k01-two-runs-one-ticket` runs the real CLI on ABC-101 with its
first model call held for 20 s (`"delayMs"` on a `model.jsonl` entry), and next to it (`alongside: ["second-run", "ABC-101"]`,
`lib/secondRun.mjs`) a second real CLI process that waits for the holder file and then runs the same ticket. The second is refused with the holder
and the next step, makes no model call and changes nothing; the first finishes and releases the lock.

## Worktrees (Stage W)

In production every pipeline run works in its own git worktree (`<repo>-worktrees/<branch-slug>` next to the checkout). Most scenarios were
written for a checkout that is already on the ticket branch and assert on that checkout, so the runner starts them with the headless escape
hatch `JOBS_PIPELINE_WORKTREES=false` (the run works in the checkout as given). A scenario that tests the worktree flow says
`"env": { "JOBS_PIPELINE_WORKTREES": "true" }`, starts on `main` (or on a branch of its own), and points `git` / `file` assertions at the run's
worktree with `"in": "worktree"` (s26 to s29). The runner also answers the docs-for-the-touched-files question ("update docs for N touched
files") with `n` unless a scenario scripts it (R9).

## Field patch (v01, v02, and the draft pull request)

| Scenario | What it pins |
|---|---|
| v01-mode-toggle-by-person | change 1: a pending decision holds the automatic PO windows but not the person's Dev/PO click; a running task still refuses it (real sidecar + ModeEngine, `lib/modeRun.ts`) |
| v02-jira-orders-and-draft-ready | changes 7 and 10: one "Move to In Progress" order, no Jira write until carried out; a draft J.O.B.S opened moves nothing; Mark ready moves to In Review (real Jira client + TicketLifecycle, `lib/lifecycleRun.ts`) |
| u02, u03, s19 (re-pointed) | change 10: `gh pr create --draft` (the gh stand-in accepts it and stores `draft`); no Jira move at opening |

Not drivable here: changes 2 (Back button) and 5 (rename ad-hoc work and its chat) live in the VS Code panel and chat host; change 3 (Jira-to-GitHub matching) and 4 (Jira board settings) need a git-branch queue world and the Jira agile board endpoints (`/board/{id}/backlog`), which the stand-in does not serve. All four are unit-tested.

## Field patch (changes 25 to 33)

| Scenario | What it pins |
|---|---|
| w25-ticket-create-screen-refuses-ac-field | change 25, the other way from h15: Jira's create screen refuses the Acceptance Criteria field (400, nothing created); the same ticket is created again with the criteria in the description. Stand-in knob `JIRA_REST_AC_NOT_ON_SCREEN=1` |
| w26-mark-all-ready-one-move | change 26: the card's "Mark all 3 ready for review" (real queue and focus builders) and the click's single In Review order (real Jira client + TicketLifecycle, `lib/field222Run.ts`) |
| w31-prs-move-to-in-review-as-a-whole | change 31: three pull requests of one ticket raise ONE In Review order, asked once, ONE Jira transition |
| w32-revert-and-let-go | change 32: Revert & Let Go over the real Jira client, a real checkout and the stand-in (history via `expand=changelog` from the world's `changelog`, `POST /rest/agile/1.0/backlog/issue`): status, backlog, unassign, the empty branch removed, the branch with work kept |
| h15, h16 (updated) | change 25: the criteria are asserted in the Acceptance Criteria field (the stand-in journals `acceptance_criteria`), not in the description |
| k02 (updated) | change 30: an unhandled stack is suggested J.O.B.S Dev |

Not drivable here: 27 and 28 (documentation gate, Resume's checks: they need the VS Code host's pipeline wiring and a documented repository world), 29 (the Agents page's Scanning state is a webview), 33 (the Dev chat of an own PR is the VS Code chat host), the click of 26 (`gh pr ready` per PR runs in the panel), a sprint to return to in 32 (the stand-in has no sprint), and the first-week items 2, 3, 4, 5 (see 2.2.1). All have unit tests.
