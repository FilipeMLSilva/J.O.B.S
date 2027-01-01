# J.O.B.S, technical details

The reference behind the [README](../README.md): what it is in full, the safety model, how it works, methods, install, configuration, commands, layout, tests and platform notes.

## Overview

J.O.B.S is a cockpit inside VS Code. One screen shows what needs you, what is
running and what you are watching: Jira tickets, GitHub pull requests,
ServiceNow incidents and the budget that pays for the model calls. A Rust
sidecar does the work, the TypeScript extension shows it, and GitHub Copilot
(through VS Code's own model API or the Copilot CLI) is the only model it talks
to.

- **Dev mode.** Take a ticket through a local pipeline: Research, Planning, Development, Tests,
  Self-Review, Checks, Documentation, Commit & Push, PR. Every run gets its own git worktree and branch.
  You decide at each gate. Pull requests are opened, reviewed and addressed from
  the same screen.
- **PO mode.** Refine stories, check them against the code and the docs, keep a
  board of what is Ready, what moved backward and what is blocked, and draft the
  comment or the ticket before anything is written.
- **Flow mode.** With every autonomy switch on, ready tickets run by themselves and
  you supervise. What happens by itself is drawn as flows you can change. See
  [Flow mode and flows](#flow-mode-and-flows).
- **ITSM.** ServiceNow incidents, requests and changes sit beside the Jira work,
  coloured by SLA, with the same consent and read-back rules.
- **Headless.** The same sidecar and pipelines run from a terminal or CI
  (`headless/`), without VS Code.

## PO pipeline

Nine steps: Draft, Refine, Edge cases, Criteria, Research, Definition of Ready, Refine by Devs, Backlog ready, Board. Refine ends with your consent and Criteria are confirmed by you. The PO takes an idea to a ticket that is Ready for Dev.

### Where Dev and PO meet

- Backlog ready feeds the Dev Ready group.
- Refine by Devs feeds Needs refinement; the technical refinement is posted to the ticket and the label removed.
- Dev plan follow-ups become local PO drafts.
- The PR step moves the ticket to In Review on the PO board.

## Flow mode and flows

Flow mode opens when all eight autonomy switches are on. There is no Start
button: a ticket that is ready is taken, developed, reviewed and brought to its
pull request, and the next one follows. The pull requests of others that wait
for your review are reviewed too.

It stops for you in four cases: something that cannot be undone or that only you
know, an access that is missing, three tries that failed, and the merge. A ticket
that waits does not hold the others.

A **flow** is a start, conditions and steps, drawn on a canvas and kept as a JSON
file on your PC.

| Part | What it does |
|---|---|
| Basic flows | Development, Review, Address comments and Refinement. Their own steps are locked. You choose the agent and the model of each step, and add steps before the first or after the last. |
| Your flows | A copy of a basic one, or one you build. They choose tickets first, from the top of the list down; the basic ones take the rest. |
| Starts | A J.O.B.S tag (Ready, Changes requested, Needs review and so on), a change on the board, a time, or your hand |
| By hand | Right-click a ticket, **Run a flow**, or **Run it now** on the flow. Only what meets the conditions of the flow is offered, and they are checked again at the click. It goes before new tickets, within the same number at a time. Nothing else starts on that ticket meanwhile. |
| Conditions | **If** and **Split** on title, label, type, priority, status, assignee, repository or tag |
| Try it | Runs the flow on what is there now. It reads for real, and writes, spends and tells nothing. |
| The yes | Switching a flow on lists what it may do and what its pull requests go without. A later change waits until you agree to it; until then the earlier version works. |
| J.O.B.S Flow | A chat agent that reads the flows and proposes a change on the canvas. It cannot keep the change, switch a flow on, run one or merge. |

**Address comments** does not follow a comment blindly. It reads the comment with the
code it points at, the ticket and your earlier decisions, and decides for each one: a
change, or an answer with the reason. The tool that takes the plan refuses one that
does not name its reason and the files it looked at.

J.O.B.S works out the tags from the state of the ticket and its pull request. Nobody
sets them by hand. No flow merges, and the checks always run before a commit.

With VS Code closed, a small process of your own account carries on the steps that
need no model (`jobs.flows.background`). It uses the same guards, and it stands
back when a window opens.

### Limits of the services

Every request to GitHub, Jira, Confluence, ServiceNow and the models goes through
one queue per service, shared by all windows on the PC (`extension/src/pace/`).

- **Before the limit:** requests are spaced out and only some run at once. The
  allowance a service reports is read from every answer, and background work stops
  at the last tenth, which is left for what you click.
- **At the limit:** nobody asks again before the time the service gives. Then one
  request goes first, and the others follow when it came through.
- **Waiting is not failing:** background work waits and goes on by itself, without
  using up a try. The Work page says which service asked and until when.

A service that does not say how much is left can still answer "slow down" now and
then. That answer is waited out, and no run fails because of it. The load tests
(`extension/src/pace/load.test.ts`) hold both cases to numbers: with a simulated
Jira that reports its allowance, 810 requests meet no refusal; with one that
reports nothing, 500 requests from five runs meet at most 25, and all are answered.

## Safety model

J.O.B.S is built so that a bug or a bad model answer cannot quietly change your
trackers or your repositories.

- **Consent first.** By default every write to Jira, GitHub, Confluence or
  ServiceNow shows the exact text and waits for you. Autonomy is off by default.
  Its eight switches (the cockpit's autonomy chip shows "n of 8") let you skip
  named questions such as the plan, commit and push, the pull request, or posting
  a review, but never the floor rules, a guarded question (for example a probable secret) or
  a merge: only your own click merges.
- **Verified writes.** After a write, J.O.B.S reads the record back. If the
  server silently ignored a field, J.O.B.S says which.
- **Provenance.** One funnel carries every Jira write, and a test fails if any
  code bypasses it. Text J.O.B.S writes to Jira, Confluence or ServiceNow
  (comments, descriptions, notes) carries the marker "Written by J.O.B.S, run
  <id>"; a field-only change has no text to mark.
- **Spend never goes outward.** Cost and the remaining budget are refused before
  anything is sent to Jira, a pull request, a commit message or ServiceNow.
- **Secret and injection guards.** Diffs, comments and model output are scanned
  for secret-shaped text before they leave the machine. Ticket text is treated
  as untrusted input: it is fenced as data in prompts, and instruction-like text
  turns off automatic decisions for that item.
- **Git.** Git commands run from an allow-list. Your worktrees are never removed
  by force and uncommitted or unpushed work is never touched; only J.O.B.S's own
  temporary review copies of closed or merged pull requests can be
  force-removed.
- **Privacy.** Credentials live in VS Code SecretStorage, never in settings or
  files. A copy of the Jira, Confluence and GitHub tokens is kept in the keychain
  of your system, so that flows can read your lists with VS Code closed; turn that
  off with `jobs.secrets.keychainMirror`. Each Jira or Confluence address has its own token that is never sent
  to another host. Nothing is uploaded to a service of ours: there is none.
  Reports that J.O.B.S writes when something breaks are sanitised first
  (secrets, e-mail addresses, hosts, IP addresses, home-folder paths and ticket
  keys become placeholders) and stay on your disk until you send them.
- **One way out.** A build-time lint (`jobs-lint`) fails the build if the
  extension or a crate reaches the network anywhere except one HTTP client
  module and the local IPC transport. Everything else goes through VS Code's
  model API, the `gh` CLI or an MCP server started as a subprocess.

## How it works

A Rust sidecar (`jobs-core`) holds the rules and the state; it has no network
and asks the extension to run each model call over JSON-RPC on stdio.

| Area | Job |
|---|---|
| `jobs-pipeline`, `jobs-plan`, `jobs-route` | Dev, PO and review stage machines; the versioned plan; rule-based multi-repository routing |
| `jobs-decision`, `jobs-rlcd` | The decision ledger and the local decision model |
| `jobs-docs`, `jobs-context` | A local documentation index; the context cap and instruction-file generator |
| `jobs-guard`, `jobs-lint` | Secret scanning, the injection fence and the mode gate; the build-time network lint |
| `jobs-record`, `jobs-learn`, `jobs-standup` | The local activity record, preference learning, the standup summary |
| `jobs-audit`, `jobs-trace`, `jobs-health`, `jobs-incident`, `jobs-resilience` | Spend and budget, run traces and replay, the health report, sanitised breakage reports, bounded retries |
| `extension/src/` | The cockpit, wizard, model routing, the Jira, GitHub, Confluence and ServiceNow clients, hardlines and the Copilot chat tools |

The full table is in the [extension's Details page](../extension/README.md).

## Methods and techniques

| Technique | How J.O.B.S uses it |
|---|---|
| Retrieval-augmented prompting with BM25 | Research gathers Jira, Confluence, repository docs, past work, ITSM and AWS sources, with citations. Docs are ranked by BM25 (lexical) over heading-aware chunks, reindexed by content hash. |
| Model routing by role | Each call is a role (summarize, light, development, plan) resolved to a Copilot model the editor lists, with a same-family fallback that is always reported. |
| Local decision model (RLCD, crate `jobs-rlcd`) | A logistic regression trained on your own past answers in the decision ledger, with isotonic calibration. It acts alone only when the Wilson lower bound of held-out accuracy reaches 95%, for 5 low-risk decision kinds; Jira writes, posting and security tickets always ask you. One in ten automatic decisions is still shown for audit. Off by default (`jobs.localDecisions.enabled`). |
| Planner and Self-Review | The plan role writes the plan, then checks the finished diff against it and the acceptance criteria; blocking findings go back to Development. |
| Test-weakening check | A diff that deletes a test, removes an assertion or adds a skip is flagged, and autonomy can never pass it. |
| Contract replay | The real shapes of `gh`, the Atlassian connector and `vscode.lm` are recorded, scrubbed and replayed against the real clients. |
| Sandbox | A whole ticket runs through the real sidecar and clients with only the outermost binaries replaced by stand-ins. |
| Mutation testing | Safety-critical modules are mutation-tested with cargo-mutants and Stryker (`jobs mutation`). |

More, including the conductor, hardlines, traces and the credit cost model, is
in the [Details page](../extension/README.md).

## Install

A `v*` tag builds the VSIX on GitHub and attaches it to a release with its
`.sha256`. Download `jobs-<version>.vsix` from Releases, check it against the
`.sha256`, then in VS Code open Extensions, choose the "..." menu, then
**Install from VSIX...**. Reload, open a folder and run **J.O.B.S: Show Status**.
The setup wizard opens by itself the first time and asks before it writes
anything.

To build the VSIX yourself you need Node 20+, a Rust toolchain and VS Code:

```
git clone https://github.com/FilipeMLSilva/J.O.B.S.git
cd J.O.B.S
bash jobs package --target <win32-x64 | darwin-arm64>     # Windows PowerShell: .\jobs.ps1 package --target win32-x64
```

The result is `dist/jobs-<version>-<target>.vsix`. `bash jobs package` with no
target builds every target in one VSIX and needs a cross-compile setup; see
`scripts/package.mjs`.

## Configure

Everything is a VS Code setting under `jobs.*`; the wizard (**J.O.B.S: Open
Setup Wizard**) fills them in and shows what it will write before it writes.
No company value is built in: every address below starts empty.

| Service | Settings | Sign-in |
|---|---|---|
| Jira | `jobs.jira.url`, `jobs.jira.user`, `jobs.jira.projectKey`, `jobs.jira.boardId` | Access token, kept in SecretStorage |
| Confluence | `jobs.confluence.url`, `jobs.confluence.email`, `jobs.confluence.spaces` | Access token; writes are off until `jobs.confluence.allowWrite` |
| GitHub | `jobs.github.host` (github.com or a GitHub Enterprise host), `jobs.github.mergeMethod` | The `gh` CLI's own login |
| ServiceNow | `jobs.servicenow.url` and the `jobs.servicenow.*` sign-in keys, `jobs.itsm.*` for the filter and the group to Jira mapping | Signs in inside VS Code's browser; no user name, PIN or code is typed or kept. OAuth settings are also available; secrets go to SecretStorage |
| Budget portal | `jobs.budget.portal.*`; the credit limits (`jobs.budget.creditsPerDay`, `creditsPerMonth`, `creditsPerRun`) work without a portal | Signs in inside VS Code's browser the same way; a portal that cannot be read falls back to local records and the bar says so |
| Several instances | `jobs.projects` (the wizard's Projects step: a Jira, GitHub and Confluence link per project) | One token per host, never sent to another |
| Models | `jobs.models.plan`, `development`, `light`, `summarize` | Whatever Copilot gives your account |

[SETUP.md](../extension/media/docs/SETUP.md) walks through the wizard and
ServiceNow. [KNOWN-LIMITATIONS.md](../extension/media/docs/KNOWN-LIMITATIONS.md)
says what has only been tried against stand-ins.

## Commands

All commands start with **J.O.B.S:** in the palette. The ones to know:
**Open the cockpit**, **Show Status**, **Open Setup Wizard**, **Settings**,
**Switch Mode (Dev/PO)**, **Ask J.O.B.S Flow**, **Stop everything**, **Resume**, **Toggle kill
switch**. `jobs <command>` in a terminal covers the same ground (`jobs jira`,
`jobs servicenow`, `jobs verify`, `jobs mutation`).

## Repository layout

```
extension/      the VS Code extension (TypeScript, esbuild); src, test, scripts, media, agents
headless/       the CLI host that runs the pipelines without VS Code
jobs-*/         the Rust workspace: jobs-core (the sidecar and CLI), jobs-pipeline, jobs-guard,
                jobs-lint, jobs-record, jobs-incident, jobs-expose, and the rest
contracts/      recorded request and answer shapes (synthetic seeds), replayed by the tests
sandbox/        end-to-end scenarios with stand-ins for Jira, GitHub and Copilot
guard-fixtures/ deliberately bad inputs the lint and the guards must reject
mutation/       mutation-testing configuration
scripts/        packaging, the golden-ticket gate, test runners
```

## Tests

`bash jobs verify` runs everything that gates a change. The pieces, one by one,
are in [TESTING.md](../TESTING.md). CI runs on Linux and Windows on every push, and the full end-to-end suites run in CI on each release tag: a release ships first, and any failures are fixed in the next patch. In short:

```
cargo test --workspace
(cd extension && npm ci && npm test)
(cd headless && npm ci && npm test)
```

## Platform notes

The extension, the sidecar and the test suites target Windows, macOS and Linux.
The packaged targets today are `win32-x64` and `darwin-arm64`; on Linux you can
build and test from source but there is no packaged sidecar. Some of the
real-window end-to-end rigs under `extension/scripts/` drive a desktop VS Code
and a Chromium and were written on Windows. They are not part of `verify` or CI.
