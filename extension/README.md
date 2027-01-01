# J.O.B.S: Just One Built-in System

J.O.B.S is a cockpit inside VS Code for developers and product owners. A small Rust sidecar (`jobs-core`) does the rule-based work, and a TypeScript extension provides the screens, the setup wizard and the Copilot chat tools. GitHub Copilot, reached through `vscode.lm`, is the only model it uses. Nothing leaves your machine except through `gh`, Jira and Confluence, and Copilot.

## What it does

- **Dev mode.** Takes a Jira ticket through Research, Planning, Development, Self-Review, Validation, Tests, Checks, Documentation, Commit & Push and a pull request. Each run works in its own git worktree, so your open folder is never switched. It also reviews pull requests in depth and drafts one batched review for you to approve.
- **PO mode.** Finds ambiguity in stories, proposes findings and cited gap-fills, turns gaps into questions, and creates or refines stories once you approve.
- **Flow mode.** A third mode, open once all eight autonomy switches are on. J.O.B.S takes your ready tickets one after another and brings each to a pull request, with nobody pressing Start. You look on, and it stops for you only when something cannot be undone or only you know it, an access is missing, three tries failed, or a pull request is ready to merge. The merge is always your click. What runs by itself is drawn as flows: Development, Review, Address comments and Refinement come with it, and you can copy them, build your own, or describe one to the J.O.B.S Flow agent.
- **Flows.** What J.O.B.S does by itself is drawn as steps you can change: something starts it, steps follow, lines lead from one to the next. Start with a ready-made one, try it without writing anything, and agree to what it may do. Flows can be exported and brought in, and go on with VS Code closed while the PC is on.
- **ITSM.** Reads and updates ServiceNow records through its own REST client: a queue, a focus view, SLA cards, routing rules and chat tools.
- **Budget.** Counts model requests and tokens per run and per day, shows an estimate in Copilot credits, and stops a run that goes over its limit. **J.O.B.S: Token Report** shows where the tokens went (by ticket, step, model and day, and every turn that ran on another model than asked), on your screen only.
- **Headless.** The same sidecar and pipelines run from a terminal without VS Code (`headless/`), with gates answered in the terminal.
- **Also.** A local activity record with an on-open briefing, a standup summary with proposed Jira worklogs, docs generation and search, multi-repository routing, and a health report.

## How it works

| Crate or area | Job |
|---|---|
| `jobs-core` | The sidecar binary. Hosts every RPC method and the `jobs verify` and `jobs mutation` commands. |
| `jobs-bridge` | JSON-RPC 2.0 over stdio. The sidecar has no network; it asks the extension to run each model call. |
| `jobs-pipeline` | The Dev, PO and review stage machines, behind ports for tickets, models, the coding agent and git. |
| `jobs-plan`, `jobs-route` | The living plan (versioned, finished milestones frozen) and rule-based multi-repository routing. |
| `jobs-decision`, `jobs-rlcd` | The decision ledger and the local decision model. |
| `jobs-docs`, `jobs-context` | A local documentation index, and the context cap, per-run scratchpad and instruction-file generator. |
| `jobs-guard` | Secret scanning, the injection fence and the mode and tool gate. |
| `jobs-record`, `jobs-learn`, `jobs-standup` | The local activity record, preference learning and the standup summary. |
| `jobs-audit`, `jobs-trace`, `jobs-health`, `jobs-incident`, `jobs-resilience` | Spend and budget, run traces and replay, the health report, sanitised breakage reports, and bounded retries with fallbacks. |
| `jobs-expose`, `jobs-lint` | The Expose Mechanism, and a build-time safety linter that never ships. |
| `extension/src/` | The cockpit, wizard, model routing, Dev and PO engines, Jira, GitHub, Confluence and ServiceNow clients, hardlines, budget view and Copilot chat tools. |
| `headless/` | The terminal host. |

## Methods and techniques

| Technique | How J.O.B.S uses it |
|---|---|
| Retrieval-augmented prompting | The Research step gathers Jira, Confluence, repository docs, past work, ITSM and AWS sources into the prompt, with citations. |
| BM25 lexical ranking | A local index over heading-aware chunks of your markdown docs, reindexed by content hash. No model or network is involved. |
| Model routing by role | Each call has a role (summarize, light, development, plan). The role resolves to a Copilot model the editor lists, with a same-family fallback that is always reported. |
| Local decision model (RLCD) | A small model learns when to answer a routine decision for you. See below. |
| Planner and Self-Review | The plan role writes the plan, then checks the finished diff against the plan and acceptance criteria. Blocking findings go back to Development. |
| Agentic test validation | After the suites run, a check confirms that each criterion is proven by a test that really ran, not skipped or focused. |
| Test-weakening check | A diff that deletes a test, removes an assertion or adds a skip is flagged, and autonomy can never wave it through. |
| Dependency-ordered conductor | Code, not a model, sequences sub-plans by their dependencies, with one writer per worktree. |
| Gates | Every commit, push, pull request and docs commit is a gate you answer Yes, No or in chat. |
| Hardlines | Fixed rules, not model judgement. Floor rules are always enforced; others can be set to warn. |
| Prompt-injection defence | Untrusted text (tickets, pull request bodies, docs) is fenced as data, and instruction-like text turns off automatic decisions for that item. |
| Static structure extraction | Types, functions and inheritance are read from source text per language, with no parser or model, for docs prompts and outlines. |
| Context budgeting | Every model input is kept under a cap, trimming untrusted blocks first and saying so. |
| Preference learning | Preference rules are proposed from your usage, with thresholds derived from the data, and need your approval. |
| Copilot-credit cost model | Tokens are converted to credits from per-model rates you can override; every figure is marked an estimate. |
| Contract replay | The real shapes of `gh`, the Atlassian connector and `vscode.lm` are recorded, scrubbed and replayed against the real clients. |
| Integration sandbox | A whole ticket runs through the real sidecar and clients with only the outermost binaries replaced. |
| Mutation testing | Safety-critical modules are mutation-tested with cargo-mutants and Stryker. |
| Run traces and replay | Every port call is recorded with hashes and a sanitised preview, and a run replays offline. |

**The local decision model (RLCD, crate `jobs-rlcd`).** It is a logistic regression trained offline on your own past answers in the decision ledger, followed by isotonic calibration. A popup answer marks the chosen option right and the others wrong, and an automatic decision you undo counts as wrong. It acts alone only when the Wilson lower bound of its held-out accuracy reaches 95%; until a kind has enough labelled data it says "not enough data yet" and the popup asks you. Only five low-risk decision kinds are eligible. Jira writes, posting and security tickets always ask you. One in ten automatic decisions is still shown to you for audit, so calibration keeps getting labels. It is off by default (`jobs.localDecisions.enabled`).

**Retrieval.** Ranking is lexical, not semantic. Documents are split by heading, scored with BM25, and a reindex touches only files whose content hash changed. PO mode fills a gap only when it can cite a passage, and docs generation quotes its cost and runs only after you confirm it.

## Safety model

- By default every write asks first, and writes are read back afterwards. A flow you switched on may do the writes it listed when you agreed to it, and only those; a change of what it does needs a new yes. Autonomy is off by default; its eight switches (shown on the cockpit's autonomy chip as "n of 8") let you skip named questions such as the plan, commit and push, or the pull request, but never the floor rules, a guarded question (for example a probable secret) or a merge, which only your own click performs.
- One funnel carries every Jira write, and a test fails if any code bypasses it. Text J.O.B.S writes to Jira, Confluence or ServiceNow (comments, descriptions, notes) carries the marker "Written by J.O.B.S, run <id>"; a field-only change has no text to mark.
- Prompts are secret-scanned before they are sent, and untrusted text is fenced as data.
- Secrets live in VS Code's secret storage. Each Jira and Confluence address has its own token, which is never sent to another host.
- The sidecar has no network. Git commands run from an allow-list, your worktrees are never removed by force and uncommitted or unpushed work is never touched (only J.O.B.S's own temporary review copies of closed or merged pull requests can be force-removed), and a kill switch stops any run.
- Reports and exports are redacted, and nothing is sent anywhere automatically.

## Getting started

1. Install the VSIX for your platform (`win32-x64` or `darwin-arm64`). See the repository `README.md` for the build.
2. Follow the setup wizard: it checks Copilot, `gh`, Jira and Confluence, and asks for your projects.
3. Run **J.O.B.S: Open the cockpit**. The status bar item and the sidebar button open it too. A queue on the left (Needs you, Running, Watching, Backlog) shows the selected item on the right: its lifecycle, the decision waiting on you, its story and criteria, its diff, tests and pull request.
4. Run **J.O.B.S: Show Status** to confirm the extension activated and the sidecar started.

## Several projects, several instances

You can work on projects that live on different Jira, GitHub and Confluence instances at the same time, for example Alpha and Beta. The setup wizard's **Projects** step asks, per project, for three links:

- the Jira board (or a ticket) link, like `https://jira.beta.example.net/secure/RapidBoard.jspa?rapidView=90305&selectedIssue=WIDG-1`: the address, the project key and the board;
- the GitHub repository link(s), like `https://beta-github.example.net/widgets/widget-app`: `host/owner/name`;
- a Confluence page link, like `https://confluence.beta.example.net/pages/viewpage.action?spaceKey=widgets&title=...`: the address and the space.

They are saved in `jobs.projects`. Every ticket then goes to its own Jira by its key (`WIDG-12` to Beta, `ACME-12` to Alpha), the Dev pipeline works in its project's repositories, research and review read its project's Confluence, and a search that names no project covers every instance. The single addresses (`jobs.jira.url`, `jobs.confluence.url`, `jobs.repo`) still work and are the first project.

Each address keeps its own token (**J.O.B.S: Set Jira token** and **Set Confluence token** ask which one). `gh` must be signed in to each GitHub host: `gh auth login --hostname <host>`.

## Expose Mechanism (optional, a test environment)

For people who want to experiment with and tune J.O.B.S. **J.O.B.S: Expose Mechanism** (or the button in the setup wizard or Settings) writes the agent definitions, prompts, repository mapping and model settings to `~/.copilot/jobs/`, and J.O.B.S then runs from those files, at your own risk. A modal warning comes first, and only "I understand, expose the mechanism" proceeds.

**It cannot be undone from inside J.O.B.S: the only way back is to uninstall and reinstall.** The first start after a reinstall backs the folder up and turns it off; nothing is deleted. While it is on, "Exposed mechanism: test environment" shows in the sidebar and on the Settings page, and **J.O.B.S: Mechanism view** shows the stages, roles, models and repositories from the exposed files. Prefer the contained version? Do nothing: the built-in behaviour is the default.
