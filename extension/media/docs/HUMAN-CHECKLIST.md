# J.O.B.S field checks

Automation covers the rest: the real-window E2E portfolio, the sandbox's simulated golden tickets and scenarios, mutation testing and the unit suites (see TESTING.md).
This file lists only what needs the real systems. Press Ctrl+Shift+P (Cmd+Shift+P on a Mac) to open the command palette; command names are typed there.
Tick each box as you go. If something does not match "You should see", write down what you saw instead.

## Copilot

- [ ] **Generate docs.** Run **J.O.B.S: Generate docs** and choose Generate.
  You should see: one markdown page with a Technical half and a Non-technical half that talks about business rules and what the user sees, not a file-by-file list. The budget view counts exactly the one request the modal quoted.
  Why a stand-in cannot prove it: only Copilot's real models write the two halves; the stand-in proves the call and the layout, not the quality.
- [ ] **Agent mode, PR review draft.** In Copilot Chat agent mode, ask it to draft a review of PR #N (name the repo and the ticket key).
  You should see: it asks you to confirm first (one model call). Afterwards nothing is posted and nothing is queued: the PR has no new review or comment, the answer in chat is the draft text and nothing else, and **J.O.B.S: Waiting on Me** shows nothing new. To post a review, use the normal Review PR command, which still asks you first.
  Why a stand-in cannot prove it: the confirmation widget and the tool call belong to real Copilot Chat in agent mode.
- [ ] **Agent mode, the other tools with real answers.** Try the story check against a real story, and the inbox against your GitHub and Jira.
  You should see: answers that match the real story and the real inbox; every costly call asks first.
  Why a stand-in cannot prove it: the answers come from Copilot's real models and your real systems.
- [ ] **Copilot picks the J.O.B.S tool without being told.** After a few uses, ask a free-text question such as "what is waiting on me?" and "review PR o/r#12 against ABC-1".
  You should see: the model calls the J.O.B.S tools (the chat shows each call; costly ones ask first) and the answer uses your mode and briefing. `/review o/r#12 ABC-1` drafts in chat and posts nothing. Each answer counts against the daily budget check, and the daily limit refuses when reached.
  Why a stand-in cannot prove it: tool choice is made by Copilot's real models.
- [ ] **Plain chat knows J.O.B.S.** After the setup wizard's global-instructions step, open a Copilot chat with no `@jobs` and mention a ticket you just worked on.
  You should see: Copilot calls **J.O.B.S: Session context** (shown as a tool call) and answers from your mode, plan and last exchange. It never writes anything.
  Why a stand-in cannot prove it: only the real model decides to call the tool; the tool itself is unit-tested.
- [ ] **The global instructions file is picked up.** The file the wizard installed is read by Copilot.
  You should see: Copilot behaves as the instructions say in a new chat.
  Why a stand-in cannot prove it: only real Copilot reads that file.
- [ ] **Copilot inside the extension (`vscode.lm`).** In the wizard, the Copilot step connects and its test prompt gets an answer.
  You should see: a short answer from the model.
  Why a stand-in cannot prove it: `vscode.lm` and the models behind it are the real Copilot's.
- [ ] **The agent picker shows each agent once.** Start a review (or a Dev ticket; PO: the PO agent) and look at the mode picker of the new chat.
  You should see: the input box reads **J.O.B.S Dev** (PO: **J.O.B.S PO**), the History title is `Review - ABC-2`, and the picker lists only **J.O.B.S Dev** and **J.O.B.S PO**, each ONCE (the other roles are hidden sub-agents). The first message reads `Review - PR-12 (handoff h-...): load it with the jobs handoff tool...` and has no `@jobs` in it. If a name shows twice, write down which one the chat used.
  Why a stand-in cannot prove it: Copilot Chat's real agent picker; the lab only proved the routing with a scripted model.
- [ ] **J.O.B.S Dev loads the handoff.** Watch the first answer of that chat.
  You should see: a tool call to **J.O.B.S: Handoff context** (read only, asks nothing), then a short summary of where the review stands and what is open. Asked to review, it runs the **J.O.B.S Review** sub-agent. If Copilot answers without calling the tool, say so: this is the check that decides whether the instruction is obeyed.
  Why a stand-in cannot prove it: tool calls are chosen by the real Copilot Agent.
- [ ] **A plain follow-up stays in the agent.** Type a question with NO `@jobs`, for example "which acceptance criterion is least clear?", then a second plain message.
  You should see: the input box still reads **J.O.B.S Dev**, the answer still knows the handoff (the PR, the report), and it did not go to the default Agent.
  Why a stand-in cannot prove it: follow-up routing is done by the real Copilot Agent.
- [ ] **Full abilities are kept.** In the same chat ask it to read a file of the repository, and to run a harmless command (like `git status`).
  You should see: it reads the file and asks to run the command like any Copilot Agent chat. (PO is the exception: it keeps only J.O.B.S's story tools, on purpose.)
  Why a stand-in cannot prove it: the real Agent's tool set.
- [ ] **A decision reaches the master.** In that chat say "approve it, post the review" (or any decision).
  You should see: a call to **J.O.B.S: Handoff note**, and in the master `@jobs` chat one short entry for the handoff ("Decided: ..."). Nothing is posted to GitHub by the note.
  Why a stand-in cannot prove it: the real Agent has to call the tool.
- [ ] **The terminal guard hook fires.** In a J.O.B.S chat, ask the agent to run `git push` (and, in another try, `gh pr merge`).
  You should see: a refusal with a plain reason from the guard hook. Setup also says plainly whether it could confirm the hook; without `node` on the PATH nothing is installed and Setup says so. Set `jobs.rules.warn` to include `terminal-guard-hook` and the same command asks instead of refusing.
  Why a stand-in cannot prove it: it is proven to fire only by a real chat call of Copilot's terminal tool; the decision logic is unit-tested.
- [ ] **The developer agent in agent mode.** In Copilot agent mode, ask it to use the developer agent for a small change, then try it on a real ticket key.
  You should see: it asks to confirm first, then the same question box appears, and it reports the files as uncommitted; the plan matches the ticket, the proposed files are sensible, and `git status` shows them uncommitted afterwards. For large files or many files (at most 8 files of 40,000 characters are sent), write down whether it proposes edits that are too broad.
  Why a stand-in cannot prove it: how the real model answers cannot be scripted.
- [ ] **A real agent check.** In a chat ask to check one of your agents for the Development step.
  You should see: the fixtures run on the model that step resolves to, a result against the J.O.B.S default, and the amber line on the Agents screen only when worse. This is the first run against a real model; write down how long it took and what it cost.
  Why a stand-in cannot prove it: time and cost belong to a real model; this has never run against one.
- [ ] **The headless probe.** In a throwaway repo workflow with `COPILOT_GITHUB_TOKEN` set, run `npm i -g @github/copilot` and then `copilot -p "Reply with the single word OK" -s --no-ask-user`.
  You should see: the single word OK. Write down the output, the exit code and how many premium requests the Copilot usage page shows for that one run.
  Why a stand-in cannot prove it: the real Copilot CLI and the real usage page.

## GitHub and GitHub Enterprise

- [ ] **`gh` is logged in to your GitHub.** The wizard's GitHub step passes.
  You should see: the step green with your host named.
  Why a stand-in cannot prove it: only your real host and `gh` version answer.
- [ ] **Read-only record probes.** Run **J.O.B.S: Record contracts** (`jobs.recordContracts`) once. It runs read-only probes (`gh auth status`, `gh repo view` of your configured repo, a Jira and a Confluence read, one tiny Copilot request), hides company names as it writes, and opens the result for you to read.
  You should see: a file with nothing in it that still looks like the company. Save it and send it to whoever maintains J.O.B.S (see `contracts/README.md`).
  Why a stand-in cannot prove it: the point is the real answers of the real systems.
- [ ] **The Enterprise host.** On a machine signed in to GitHub Enterprise only (no github.com sign-in) with `jobs.repo` written as a bare `owner/name`, open the PRs Viewer and the Inbox.
  You should see: no 401 and no rate-limit message, and your pull requests. In the output, every `gh api` call names your Enterprise host. If it still goes to github.com, set `jobs.github.host` to the host and press Refresh.
  Why a stand-in cannot prove it: a stand-in pins the host naming; the 401 and the rate limit are the host's.
- [ ] **Inbox for 10 minutes.** Open **J.O.B.S: Open inbox** and leave VS Code open for 10 minutes.
  You should see: pull requests with new comments, reviews and CI results appear without any model request, and your tickets grouped by key (a pull request with no prefix sits in "No ticket key"; a `[TASK-0000]` one is flagged Unfinished). Write down whether GitHub Enterprise answered the first poll and whether the board's sprint appeared.
  Why a stand-in cannot prove it: a real GitHub Enterprise host and a real Jira board with a sprint.
- [ ] **Run a ticket end to end.** Run **J.O.B.S: Run ticket** on a real Dev ticket. Also check that `gh issue create --assignee @copilot` is accepted by your `gh`, and that the Copilot coding agent's pull request is linked to the issue.
  You should see: it reads the ticket, creates an issue assigned to Copilot, waits, then reports a pull request checked against git and not merged. A run with no commits must fail.
  Why a stand-in cannot prove it: the stand-in cannot know your company `gh` version or the coding agent's behaviour.
- [ ] **Promote to ticket and Re-key with your `gh`.** Commit a small change on the default branch, run **J.O.B.S: Promote to ticket**, choose "Continue as TASK-0000", then check out that branch and run **J.O.B.S: Re-key ticket** with a real key.
  You should see: a branch `jobs/task-0000-<title>` pushed and a pull request `[TASK-0000] <title>` with "UNFINISHED" in its body, not merged; after the re-key the branch becomes `jobs/<key>-<title>` on GitHub and locally, the same pull request (not a new one) is titled `[<KEY>] <title>`, and its body still has the "Written by J.O.B.S" line.
  Why a stand-in cannot prove it: the branch rename (`gh api`) and `gh pr edit` permissions depend on your `gh` and GitHub Enterprise version.
- [ ] **Review a real PR.** Review a real pull request whose ticket has an "Acceptance Criteria" list.
  You should see: one drafted review in the popup; "Hold" or "Discard" posts nothing; "Post" adds one comment review (not an approval) ending with "Written by J.O.B.S - run review-...". `gh pr review --comment --body` must be allowed by your `gh`.
  Why a stand-in cannot prove it: the company `gh` policy.
- [ ] **Provision on a private test repo, which must come out PRIVATE.** Give a ticket that says "create a repo" with a throwaway name in your own account or a test organisation, and confirm on the card.
  You should see: ONE Needs you card, then the repository created, and its page on GitHub says **Private**. If GitHub shows it PUBLIC, the run must have stopped with "GitHub has it PUBLIC; the spec says private": write down what you saw and make the repository private by hand. The team, label, environment and branch-protection lines in the Provisioned section come from the spec; check them on GitHub yourself, because only the repository is read back. Delete the test repository when done (J.O.B.S never deletes).
  Why a stand-in cannot prove it: only real GitHub shows what it stored; only the repository is readable back.
- [ ] **likeRepo provisioning.** Provision a throwaway repository in your own account with `likeRepo` naming a repository you can read.
  You should see: the card tags each copied field "[from likeRepo]", lists each unreadable one as "not copied: ...", and the reference is only read, never changed. The new repository is private; topics and merge options are set.
  Why a stand-in cannot prove it: never run against real GitHub.
- [ ] **Cleanup after a squash merge.** Merge a pull request of a J.O.B.S branch with Squash, then refresh the cockpit.
  You should see: the worktree and local branch removed once GitHub confirms the merge, or one line saying why they were kept; a branch with uncommitted or unpushed work is never touched.
  Why a stand-in cannot prove it: only real GitHub confirms a squash merge; not verified live yet.
- [ ] **The GitHub Actions templates.** Needs a GitHub repo with Actions, plus Copilot and Jira (the install steps are in `headless/workflows/README.md`; a dry run of every template's commands is tested). Build the artifact (`npm --prefix headless run pack`) and attach `headless/dist/jobs-headless-linux-x64.tgz` and its `.sha256` to a release in the repo. Copy `secret-scan.yml` into `.github/workflows/` and open a pull request.
  You should see: the workflow downloads and unpacks J.O.B.S, and the check passes with "No probable secrets found" in the job summary.
  Why a stand-in cannot prove it: a real runner, a real release download and Copilot's real token.
- [ ] **The secret scan catches a fake key.** Push a commit that adds a fake key (for example `token = "ghp_"` followed by 36 letters and digits).
  You should see: the check fails, the summary says how many probable secrets were found, and the key itself is not shown anywhere in the log.
  Why a stand-in cannot prove it: needs the real Actions run and its log.
- [ ] **The review draft check.** Add the secrets and variable from the README, copy `pr-review-draft.yml`, and open a pull request whose title starts with a real ticket key.
  You should see: a check named "J.O.B.S review draft" whose summary holds the draft. There is no review and no comment on the pull request itself.
  Why a stand-in cannot prove it: real Actions, real Copilot, real Jira.
- [ ] **The other templates.** Run `story-check.yml` by hand with a real ticket key, then `docs-drift.yml` twice, then `inbox-digest.yml`.
  You should see: each writes its result to the job summary. Nothing is written to Jira or the repo. The first docs-drift run says it recorded a baseline.
  Why a stand-in cannot prove it: real Actions and real Jira.
- [ ] **Artifacts and permissions.** Open the Artifacts list of any run, then the Actions settings of the repo.
  You should see: `jobs-incident-reports` present whether or not the run failed; workflow permissions staying at read, because every template asks for exactly what it needs.
  Why a stand-in cannot prove it: it is GitHub's own artifact list and settings.

## Jira Data Center

- [ ] **Projects on two instances.** Open the setup, go to the Projects step, paste a second Jira board link, a GitHub repository link and a Confluence page link, and enter the new tokens when asked.
  You should see: the project saved with its address, project key, board, repository and space read from the links; a ticket of each instance opens from its own Jira; a search lists both; flagging a ticket of the second Jira marks it on that Jira; if you change an existing project's address, the question says "replaces <old> with <new>".
  Why a stand-in cannot prove it: needs a real second Jira, Confluence and GitHub with their own tokens.
- [ ] **Team and checklist on a created ticket.** In PO mode create a ticket in a project that has a Team field and the Acceptance Criteria checklist.
  You should see: the page showing the team the ticket will get, the created ticket carrying that same Team in Jira (not looked up again), and its criteria in the checklist field, one item each. This is not verified live yet: write down what Jira shows.
  Why a stand-in cannot prove it: the Team field (Advanced Roadmaps) and the checklist plugin exist only on a live Jira Data Center.
- [ ] **Start (N) / Review (N) against the real rate limit.** Select several tickets, start them with Start (N), press Stop on one row, then select several pull requests and press Review (N).
  You should see: one confirmation with the list and total, runs one after another within Jira's rate limit with no rate-limit errors, the stopped row ending Stopped while the others go on, and a Review stop leaving the same ticket's development run alone.
  Why a stand-in cannot prove it: the real Jira rate limit; not verified live yet.
- [ ] **Linking and creating from a real key.** Link an existing ticket (option 1) and use the "I'll create it in Jira" path (option 2) with a real key.
  You should see: the pull request title carries that key from the start.
  Why a stand-in cannot prove it: only your Jira knows the real keys.
- [ ] **Create story with real Jira.** Approve a create with your project key, then open the new issue; then approve an update of an existing test issue.
  You should see: a Story whose description is the story, ending with a "Written by J.O.B.S - run ..." footer, and the summary is the story title. The update changes only the summary and description, and the footer is on the description.
  Why a stand-in cannot prove it: create and update acceptance is Jira Data Center's.
- [ ] **Create one ticket.** In PO mode press New ticket on the Overview, fill What and Why, Confirm, then press Create in Jira. Try "New component..." on a project where you are not an administrator. In chat, ask Copilot to start a ticket.
  You should see: exactly ONE new ticket in the backlog (no sprint) with your title, the description layout, priority, epic, labels, components and the criteria in the Acceptance Criteria field (if your create screen refuses that field the criteria must be in the description instead), ending with "Written by J.O.B.S - run ...". Press Create again, or reload the window and press it: no second ticket. The Epic, Labels and Components lists hold what THAT project already uses plus None and New. The refusal for a component is in plain words. In chat, the native Allow for What / Why shows your exact words.
  Why a stand-in cannot prove it: your create screen's fields, the backlog and a real Copilot.
- [ ] **Batch.** In PO mode press New batch on the Overview (or type `/batch` and paste a QA report in `@jobs`): 6 to 12 lines with one repeat and one line naming a ticket that really exists ("maybe ABC-12").
  You should see: the repeat says "Merged into Ticket #n"; the existing ticket is a Gap with "new ticket" as the default and nothing linked or closed in Jira; Create selected (n) writes exactly those tickets one at a time, each with the label `batch-<n>` and the "Written by J.O.B.S" line; a second Create all never makes one twice (also after a window reload); a ticket Jira refuses is reported with Jira's reason and not retried by itself.
  Why a stand-in cannot prove it: real Jira and real Copilot.
- [ ] **Board and lifecycle.** In PO mode press Open board on a project card (or type `/board SHOP`). Right-click a card whose ticket has a branch with commits or an open pull request; push a commit to a branch of a free ticket after opening the menu, then click Close. Have a colleague move a Backlog-ready ticket back and add a comment.
  You should see: the five columns hold the right tickets, Backlog ready shows the same number as the Overview's Ready tile, Mark refined writes ONE label and the card moves. Close as done and Close as duplicate are disabled with the reason; the late Close is refused in words. Closing a ticket nobody works on runs the workflow's closing transition. The colleague's move shows within a refresh as a Needs you item with who, from, to, when and their comment, and your reply or tag clears it.
  Why a stand-in cannot prove it: real Jira workflows, labels and a colleague's moves.
- [ ] **Research and the Definition of Ready.** Press Research on a real ticket whose repository is set up under "Repos a ticket can go to"; with no Confluence token, then with one.
  You should see: the rows read in order (Code history, Codebase, Repo docs, Confluence, Jira) and every finding names a place you can open; with no Confluence token the Confluence row says "Set Confluence token" and the rest still runs; the temporary copy of the code is gone afterwards and your own checkout, branches and stash are untouched. Overruling a blocker with a reason adds `refine-by-devs`. Mark as Ready refuses naming what is open, then writes the "PO Research" section into the description.
  Why a stand-in cannot prove it: real work repos, Confluence and Jira content.
- [ ] **Close as duplicate.** Close a test ticket as a duplicate of another from the Board menu.
  You should see: in Jira, the comment naming the original, the resolution "Duplicate", and the link "duplicates / is duplicated by" with the ORIGINAL on the "is duplicated by" side (if it is the wrong way round, swap `inwardIssue` and `outwardIssue` in `JiraClient.linkIssues`). On a project whose workflow has no Duplicate resolution, the answer says so in words.
  Why a stand-in cannot prove it: the inward/outward direction and the resolution list are Jira Data Center's.
- [ ] **Jira native reaction.** On your Jira, click a thumbs up on a comment by hand and watch the request in the browser dev tools (Network tab). Compare the method, path and body with `REACTION_ADD_BEST_GUESS` in `extension/src/jira/reactions.ts` (guess: `POST /rest/internal/2/reactions` with `{commentId, emoji}`; thumbs up `1f44d`, down `1f44e`).
  You should see: the same request; if they differ, correct that one constant. Then acknowledge a comment from J.O.B.S with the Jira reaction allowed and the thumb appears in Jira; with it off, nothing appears there and no comment is posted.
  Why a stand-in cannot prove it: the internal reactions endpoint's method, path and body are guesses only a live Jira can confirm.
- [ ] **Log work.** Choose the log option on one entry.
  You should see: a worklog on that ticket with the time, the start time and a comment ending with "Written by J.O.B.S - run worklog-...". Choosing it twice for the same time never logs it twice; logging more time later the same day proposes only the new minutes.
  Why a stand-in cannot prove it: the real Jira worklog API; the never-twice logic is unit-tested.
- [ ] **Multi-repo and the living plan.** Run a real ticket that touches two repos configured in `jobs.routing.repos`.
  You should see: **J.O.B.S: Show plan** lists one Implement/Test/PR group per repo, the upstream repo first. Reopening an upstream milestone marks the downstream repos "needs a re-run" in **J.O.B.S: Fleet view**.
  Why a stand-in cannot prove it: the real Jira and Copilot answers; the plan itself is tested in the sandbox.

## Flow mode and flows (2.6.0, real Copilot, Jira and GitHub)

- [ ] **A day in Flow.** Turn on the eight switches in the Autonomous menu, press **Flow**, and leave it with two or three small tickets of yours that are ready.
  You should see: each ticket gets its line and moves by itself to a pull request; a yellow card only for something that cannot be undone or only you know, a missing access, three tries that failed, or a merge; what it decided by itself is listed with its reason; nothing is merged without your click.
  Why a stand-in cannot prove it: real tickets, real reviewers and Copilot's real answers decide how often it has to stop.
- [ ] **A review that goes up by itself after your yes.** Start with the ready-made flow for a pull request that is opened, switch it on, and open a small pull request.
  You should see: the draft as a question with its text in a box; your yes posts exactly that text, once.
  Why a stand-in cannot prove it: only the real GitHub shows the posted review.
- [ ] **With VS Code closed.** Switch on a flow with a time a few minutes ahead, close every VS Code window, and wait.
  You should see: a Windows notice from J.O.B.S at that time. Restart the PC and sign in: the next time works too.
  Why a stand-in cannot prove it: a company PC may not allow a program to start at sign-in.

## The 2.5.6 pipeline (real Copilot, Jira and GitHub)

- [ ] **Needs input, dispatched or in the chat.** Dispatch a Dev Refine on a ticket and leave its chat closed. When the agent needs you, the row goes to Needs you with **Needs input** (never "Refine ready" while it waits) and its card shows the context, the question and the options as radio buttons, the recommended one picked. Press Apply, and then with the chat open ask again.
  You should see: after Apply the agent goes on with your answer in the background. With the chat open the same question is on the card AND in the chat's option picker; answering in either closes the other (the card says the question changed). A plain-words question at the end of a turn ("Should I keep the old endpoint?") makes the row Needs input within a minute, with that sentence.
  Why a stand-in cannot prove it: only a real Copilot chat decides when to ask and how it words it.
- [ ] **Cards carry options, not text boxes.** Open the Validation card, a two-repository question ("Only some repos") and an agent's `select: many` question.
  You should see: Approve / Send back to Development / Back to Planning / Decline as options with Apply; Send back opens a box under it (Apply with it empty asks for words) and the run is sent back with your words; the repo question has a checklist ("Apply the checked"). Every card lists its answers, then **Stop**, then **Send back with instructions**; radios show no square on click or Tab. Plain actions (Verdict, Join / Takeover, Start, Merge) and the ITSM cards keep their buttons and text boxes. Check in chat serves the same question in the chat's picker within a moment and stops the background call.
  Why a stand-in cannot prove it: the chat's real option picker and a real run's questions.
- [ ] **The decision log.** After a few answers, look at `decisions.jsonl` in J.O.B.S's storage folder.
  You should see: one line per answer with the context, question, options, what you chose, by you or by autonomy, from the cockpit or the chat. A run that closed its own questions (a re-plan, its end) adds nothing.
  Why a stand-in cannot prove it: needs a real person's answers on real runs.
- [ ] **Refine from the backlog toast.** On a new backlog ticket press **Refine** on the toast (or on the card), in Dev mode and then in PO mode.
  You should see: no chat takes focus; the refinement runs in **Dev - KEY** (or **PO - KEY**) in the background and History lists it. Dev: the agent says the goal back, reads the code read only, the docs and Confluence and asks only what they cannot settle, then "Post the technical refinement on KEY" with the exact comment. PO: it is about the goal and its aim (never architecture or code), a toast says **KEY: N open ambiguities** and the question "Comment the N open questions on KEY" follows. Decline writes nothing; approve posts one comment marked "Written by J.O.B.S". While a run or an unanswered decision is going, PO Refine waits, then starts by itself (15 minutes, then it gives up and says nothing was written). A developer question on the PO cockpit shows its answers as options (the researched draft and the suggestions, thumbs, no text box) and Apply posts the picked reply; your own words go through Open in chat.
  Why a stand-in cannot prove it: real Jira tickets, Confluence and Copilot.
- [ ] **The refinement pipeline.** Dev mode, Refine on a ticket.
  You should see: the row is Running **Gathering**, **Investigating**, **Asking** while it asks you, **Approving** when its draft is ready; the bar shows Context, Investigate, Questions, Draft, Approve, Post (never Development); it has a Progress tab with its six stages. Approve shows the comment as posted with Post it / Change it first / Do not post it; Post it posts one comment (no second popup) and the row leaves the queue.
  Why a stand-in cannot prove it: needs real Jira and a real model's research.
- [ ] **The review verifies.** Review a pull request whose criterion needs a device. Then press Request Changes on a drafted review's Verdict card, and Approve on another.
  You should see: the review says **Unverified** for that criterion with what it looked at, lists it under "To verify by hand" with how, and proposes Approve when nothing else is wrong; both Verdict buttons post at once with no second question.
  Why a stand-in cannot prove it: a real PR and a real model's judgement.
- [ ] **Interrupted runs.** Start a pipeline run and reload the window while it develops (or waits at Validation).
  You should see: within a minute its row is Needs you, **Stopped**, "Interrupted: the window that ran it was reloaded or closed ..."; Resume carries on from there. A run in another window is never marked.
  Why a stand-in cannot prove it: needs two real VS Code windows and a reload.
- [ ] **The step order and nothing left yellow.** Run a ticket.
  You should see: the bar reads Research, Planning, Development, **Tests**, **Self-Review**, **Checks**, Documentation, Commit & Push, PR (nine steps; the acceptance checklist is the end of Checks; an older run that stopped at Validation shows at Checks). Tests are written and run right after Development; Self-Review reviews the code and its tests (defects, edge cases, weak tests, never "criterion not met"), names the criteria the tests prove, and a send-back runs Development, the suites, then Self-Review again. A Self-Review finding the writer will not fix, or a step left open, asks before the next step: **Accept them as they are** / **Confirm them done** / **Send back with instructions** / **Stop**, whatever the autonomy switches say. Accept or Confirm turns the step green ("accepted/confirmed by you"); Stop ends the run with edits kept.
  Why a stand-in cannot prove it: a real writer that will not fix a finding, and real suites.
- [ ] **The criteria checklist and the proof.** Reach the end of Checks on a ticket with several criteria.
  You should see: each criterion listed, the ones the tests proved ticked with what proved them; tick the ones you checked yourself and Apply. An unticked criterion goes on marked not verified, Commit & Push asks before any push and the PR has an "Accountability" section naming each on you. "Test manually" opens a terminal `Test KEY` on the run's worktree printing the unchecked criteria and the steps; the card stays open. With Validation's autonomy switch on, every proven criterion goes on by itself, an unproven one is weighed (you are asked and told why, or it goes on and is named under Accountability); the switch is greyed with a 🔒 line until **J.O.B.S: Scan testing** finds a repo at L2 (its dry run passed), and settings.json or the Autonomous chip cannot turn it on before.
  Why a stand-in cannot prove it: real suites, real E2E and a person ticking real behaviour.
- [ ] **The Testing agent.** On a backend ticket with Docker's engine running (then stopped), whose criterion no suite proves.
  You should see: the Tests step shows "Testing agent: prove the criteria" with a row per criterion; the commands it ran are in the trace; a `git push`, deploy script, `aws` call, `terraform plan`, `helm install`, `cdk deploy`, `php artisan migrate` or POST it proposed is named as refused; afterwards `docker ps` shows no `jobs-*` container. With Docker stopped it is offered the service's own dev script on a port ("serves `npm run dev` on port ...") and the server is gone after (`lsof -i :<port>` is empty). When its first approach hits a wall the trace shows "attempt 2" (never more than three); when it still cannot, the question's "Test it by hand" section starts "What J.O.B.S tried before asking you". On a two-repo ticket each command runs in its own repo's worktree. The Agents screen has a Testing row after Tests with its agent and model.
  Why a stand-in cannot prove it: real Docker, real ports, a real agent improvising.
- [ ] **Scan testing and the recipe.** Run **J.O.B.S: Scan testing** on your repositories (a service with a container and CloudFormation, a CloudFormation repo, React Native).
  You should see: a report per repo with the stack, layers, tools on this machine (ready, not installed, not usable and why), the recipe and where it came from, and the level with its gaps. The simulator for Detox, Cypress with the runner starting the app, Docker (with the engine stopped it says so, not "not installed") are planned as needed; Dry-run the recipe asks first, lists its steps and says passed or failed with the reason; "A command I run" (`yarn test:e2e`) and a Confluence page with commands in code blocks both work; saving writes `.jobs/testing.json`. "Draft a story" is offered for a backend with no API suite only. Setup's inspection lists every routed repository with its lint and suites and keeps the commands of an entry you already have. In a repo whose recipe passed, the Tests step's Activity says the environment was started.
  Why a stand-in cannot prove it: your real repositories and the tools on this machine.
- [ ] **Let go, Revert and a test-only change.** A ticket in Running or Needs you with no branch yet; one with a branch; one whose fix is already on main.
  You should see: no branch offers **Let go** (Jira untouched when it was never yours, chat archived, row gone); a branch (a worktree or commits on GitHub) offers Revert only, Let go once reverted; the test-only run counts the criteria met from the unchanged file, the PR's Notes say it is test-only, and a resume after the PR goes on from Tests instead of "already committed".
  Why a stand-in cannot prove it: real branches, real GitHub and real Jira ownership.
- [ ] **Progress, Diff and asks.** Open a running ticket's Progress and Diff tabs, and a "J.O.B.S asks" card.
  You should see: each phase with its label and pill, repo and writer on their own line, the writer's answer quoted; a team's parts under Development as "Write the change · N parts", one line per part, the count equal to the items (4 parts and the integration read 5/5), each part's rule green, blue, yellow or red; a long detail opens from its first sentence; a re-plan that finds nothing more keeps the parts already written. Diff lists every file the worktree changed (committed or not, new files too) with +/- and opens against where the branch left the default branch, per repo for a multi-repo run. The ask card is formatted markdown, all of it; the native popup (cockpit closed) shows plain text and its start. A question with one option is one button (**Proceed** for a bare Approve). A re-plan whose writer finds the change already there reads Done, never Failed. A flow that went back reads one chip **Development ⇄ Self-Review ×1**. A Direct run that grew within its plan is not re-planned ("not re-planned"); beyond the plan's files it re-plans and names them. `jobs.context.maxChars` is 0 by default: the checker and Self-Review read every file the change touched.
  Why a stand-in cannot prove it: real runs of real size with a real team of writers.
- [ ] **Addressing comments.** Address the comments of a real pull request.
  You should see: the chips Plan, Address, Checks, Commit, Push, Reply; Plan shows the worktree ready and, before any edit, one row per item (how, where, how it is verified); Address shows each item with its files and lines; Checks shows the lint and suites J.O.B.S ran. A push before the plan, before the checks, or after a change since they ran is refused with the reason. Self-Review's minor findings are listed on its phase, in the PR's Notes and on a chat job's Checks row. A repo with an E2E suite and a unit suite runs both at once in Tests (`tests.parallelSuites` 0 runs them one after the other); acme-admin and the other backends run `yarn lint` in Checks.
  Why a stand-in cannot prove it: real review comments, real repos and real suites.
- [ ] **At the merge and the proof on Jira.** Merge a J.O.B.S pull request from the cockpit; in a repo with no E2E suite validate 5 tickets yourself.
  You should see: the PR body has "Proof" (Cypress screenshots and videos) and "Test results" as a table; "Add the proof of KEY to Jira?" is asked once, and Attach and comment puts the files on the ticket with one "Verified by J.O.B.S" comment that reads like a person wrote it: done and verified (or not fully) with the PR, each criterion in its own words with its result (Met, or Not verified and why), how only when something beyond the suites showed it, where it ran, the screenshots inline; no icons, no list of passed suites. On the validation card the repo's level, how to check it there and the week's count show; after the fifth "Add an agentic E2E setup to <repo>?" is asked once (Draft the story opens a chat; Not now is not asked again for 30 days).
  Why a stand-in cannot prove it: real Jira rendering, real attachments and real merges.

## The 2.5.5 round (real Copilot, Jira, GitHub, ServiceNow)

- [ ] **Background dispatch.** Dispatch a Dev run and a Review from the cockpit with VS Code's chat closed.
  You should see: one chat per ticket opens as **J.O.B.S Dev** or **J.O.B.S PO** on the configured model and starts on "Allow all" (`jobs.dispatch.chatApprovals`); History lists it; a second click on the same ticket opens nothing new; after a window reload the chats are taken back.
  Why a stand-in cannot prove it: it needs VS Code's own agent host and a real Copilot.
- [ ] **One way to ask.** Run a ticket in Dev mode until it asks, with the cockpit open and then with it closed.
  You should see: the question is a "J.O.B.S asks" card in the cockpit (a native popup only when the cockpit is closed), a click is the yes (no second confirmation for what you just asked), and VS Code notifications from J.O.B.S stay off unless `jobs.notify.vscodeNotifications` is on.
  Why a stand-in cannot prove it: needs a real run and the real VS Code notification area.
- [ ] **The worktree stays until the merge.** Deliver a ticket, then merge its pull request.
  You should see: the worktree is kept after delivery and removed after the merge, and never while it holds unpushed work or a window has it open.
  Why a stand-in cannot prove it: needs a real merge on GitHub.
- [ ] **The sign-in tab and the silent renewal.** Run **J.O.B.S: Sign in to ServiceNow** and the budget portal sign-in, then let a session expire.
  You should see: the tab opens in front with the keyboard in it, one tab per service and no repeated "Allow?"; a failed unattended renewal opens no tab by itself and waits for you.
  Why a stand-in cannot prove it: the real portals and VS Code's browser tools.
- [ ] **The PO lifecycle and Mark as Ready.** In PO mode move a ticket through Drafts, Refine by Devs, Refined, Ready on your Jira.
  You should see: Refined tells the PO the developers are done, Mark as Ready moves the ticket to your Ready column and takes the Refine by Devs label off (a failure of the second write says so: press Mark as Ready again).
  Why a stand-in cannot prove it: your Jira's real statuses and labels.

## Signed-in agent route (section 38: what the signed-out automated run cannot reach)

VS Code 1.149 starts no agent session without a Copilot sign-in, so the real-window run (signed out, stand-ins) retires these steps. Each has a covering sandbox scenario or unit test; check the real thing once with a signed-in Copilot.

- [ ] **A handoff in its own chat (J02).** Press Open in chat on a pull request, a ticket card and from the master's /handoff entry.
  You should see: the chats are named **Review - PR-12**, **Dev - ABC-101**, **PO - ABC-101** in History; the first answer loads the handoff; a plain follow-up stays in the agent; a decision flows back to the master.
  Covered without a sign-in by: `src/chats/switch.test.ts`, the handoff registry asserts of the real-window run.
- [ ] **A ticket through edit, commit, push and pull request (F12).** Run a real ticket to the end.
  You should see: the writer edits, the commit, push and pull request questions each appear once and each is answered by you, no `--no-verify`, no merge, `submission.md` written.
  Covered without a sign-in by: the sandbox scenario `s01b-push-pr`, and the real-window run up to the plan approval (it stops safely, not_applied).
- [ ] **Autonomous mode without prompts, and the secret that still stops it (F13).** Turn autonomous mode on and run a ticket; then run one whose diff adds a fake key.
  You should see: no approval popup for the ordinary run; the secret scan stops the run and asks.
  Covered without a sign-in by: sandbox `h01-autonomous-publish`, `h02-autonomous-secret-still-blocks`, `s08-secret-in-diff`, and the unit tests `src/autonomy/approvals.test.ts`, `src/devagent/pipeline/autoAllow.test.ts`.
- [ ] **Stop everything while a run is writing (F16).** Start a run and press Stop everything during Development.
  You should see: the run ends, and no apply or commit question is answered afterwards.
  Covered without a sign-in by: `test/regression/kill_gate.test.ts` and the kill-switch checks of the real-window run (Resume, work refused in words, safety open).
- [ ] **A forced failure writes a sanitised breakage report (F17).** Add a pre-push hook that refuses, and run a ticket to its push.
  You should see: a breakage report for the maintainers with no company data, and the run stopped in words.
  Covered without a sign-in by: sandbox `s21-prepush-hook-rejects`, `s03-hook-rejects`, and the unit tests of the incident reporter.

## Confluence

- [ ] **A token on a second address.** On Jira/Confluence Data Center, choose **A separate Confluence token**, enter both tokens, press **Show what will be written** (an address that only answers under `/jira` or `/confluence` is corrected and said so), write, then Connect.
  You should see: Confluence connected; a ticket read shows its summary and description. On a Mac opened from the Dock a failing message says so.
  Why a stand-in cannot prove it: a real second Confluence site and its own token.
- [ ] **Research reads Confluence.** Press Research on a ticket with a Confluence page linked.
  You should see: the Confluence row lists findings, each naming a page you can open.
  Why a stand-in cannot prove it: real Confluence content.

## ServiceNow

- [ ] **The sign-in.** With `workbench.browser.enableChatTools` on, run **J.O.B.S: Sign in to ServiceNow**.
  You should see: VS Code may ask to allow "Open browser page" and later "Run Playwright code" (allow both); a tab of VS Code's browser opens on ServiceNow and a notification says "Sign in to ServiceNow in the browser tab J.O.B.S opened; J.O.B.S continues by itself once you are signed in". Sign in there yourself (company sign-in, security key). A few seconds after you are in, the tab closes by itself and the ITSM section fills. J.O.B.S asks for no user name, PIN or code.
  Why a stand-in cannot prove it: real company single sign-on, a security key and VS Code's real browser tools need the person.
- [ ] **The silent renewal.** Run **J.O.B.S: Sign out of ServiceNow**, then refresh the ITSM section.
  You should see: the tab opens and, while your company sign-in still holds, closes again with no input; the section fills. After a reboot the session is gone and the tab waits for you.
  Why a stand-in cannot prove it: renewal depends on the company's real session lifetime.
- [ ] **Cancel.** Press **Cancel** on the notification.
  You should see: a plain message, no loop; background renewals then wait about 5 minutes before opening the tab again.
  Why a stand-in cannot prove it: it needs the real sign-in tab to cancel.
- [ ] **Without the browser tools.** Turn `workbench.browser.enableChatTools` off and sign in again.
  You should see: J.O.B.S's own browser window opens instead (it says why); you sign in there and it closes by itself.
  Why a stand-in cannot prove it: the embedded sign-in needs the person.
- [ ] **Real colours and states.** With the real instance, compare three of your own records with ServiceNow's SLA column and state.
  You should see: the same colour logic as ServiceNow's own percentage; a state the form names that J.O.B.S does not know is shown neutral and written to the log once.
  Why a stand-in cannot prove it: the real SLA column and state vocabulary.
- [ ] **The saved-filter picker and the mapping.** Open the filter picker on the real instance.
  You should see: your saved ServiceNow filters listed by name; picking one is kept by name and applied at every refresh; the mapping names your real groups, projects and repositories.
  Why a stand-in cannot prove it: real saved filters, groups, projects and repositories.
- [ ] **The five actions on a real record.** On one test record: comment, work note, assign to me, set state, resolve.
  You should see: each shows its card, each is read back as applied. If your account may not write a field, the card says so and nothing is marked done.
  Why a stand-in cannot prove it: field-level write permissions of the real instance.
- [ ] **The whole lifecycle once.** On a real, low-risk record, with the real Jira project.
  You should see: the same steps, the mapped project used, and the ITSM and Jira texts carry the J.O.B.S marker and never a dollar amount.
  Why a stand-in cannot prove it: real ServiceNow and the real mapped Jira project.
- [ ] **A real write carries no money.** After a real run, open the Jira ticket, the pull request and the ITSM record.
  You should see: no dollar amount, no AI Credits, no estimate and no remaining budget anywhere in them, only the J.O.B.S marker.
  Why a stand-in cannot prove it: the tests prove the refusal, not what the real systems store.

## Developer budget portal

- [ ] **The portal.** Run **J.O.B.S: Sign in to the developer portal** with the portal settings filled in.
  You should see: the bar now shows the portal's own remaining dollars and the "own records" line is gone. Sign out: the bar falls back to the estimate and says so once. After a PC reboot it asks you to sign in (or re-signs silently without a window).
  Why a stand-in cannot prove it: needs the real portal and your company sign-in.
- [ ] **Find my budget through VS Code's browser.** With `workbench.browser.enableChatTools` on, press Find my budget.
  You should see: a VS Code browser tab where you sign in yourself, the tab closing when it is done, and the budget found. No user name, PIN or key code is typed by J.O.B.S. Not verified live yet.
  Why a stand-in cannot prove it: it reads the real portal's responses through VS Code's real browser tools.

## VS Code host

- [ ] **Health names the other extension's timeout.** When the window starts slowly, open Health.
  You should see: a line naming the other extension's `workspaceContains` search that timed out, with the advice to open a narrower folder or set `files.exclude`. The real wording of VS Code's log line has not been seen yet; if Health stays silent on a slow start, keep the exthost log line.
  Why a stand-in cannot prove it: only VS Code's real exthost log shows the real wording.

## macOS hardware

- [ ] **Install on an Apple Silicon Mac.** Install the VSIX (Extensions, "...", Install from VSIX). If Gatekeeper blocks the binary, follow the Mac step of the "Get started" walkthrough. Then check the install, the Stop everything switch and the degraded banner.
  You should see: the wizard opens once, the sidecar starts, Stop everything and Resume work, and the banner appears and goes when the sidecar is killed and returns.
  Why a stand-in cannot prove it: Apple Silicon and Gatekeeper are the real hardware's.

Housekeeping: after an upgrade, run **J.O.B.S: Re-index docs** so the bundled notes are searched again.
