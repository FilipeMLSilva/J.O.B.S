# J.O.B.S pipeline templates (E5)

Five GitHub Actions workflows that run J.O.B.S behaviours without an editor. Copy one into a
repo's `.github/workflows/`, add the secrets it lists, and it runs. All five are read-only.

| Template | Runs on | What it does | Needs |
|---|---|---|---|
| `pr-review-draft.yml` | pull request opened, updated, reopened | Drafts a review against the Jira ticket and shows it as a **check-run summary** (and in the job summary). Never posts a PR review or a PR comment. | `COPILOT_GITHUB_TOKEN`, `JOBS_ATLASSIAN_TOKEN`, var `JOBS_JIRA_URL` |
| `secret-scan.yml` | pull request, push | Scans the diff for secret-shaped text. **Fails the check** when one is found. The matched text is never printed. | nothing |
| `story-check.yml` | by hand (`workflow_dispatch`), input `ticket` | Checks a Jira story against the docs; proposals go to the job summary. | `COPILOT_GITHUB_TOKEN`, `JOBS_ATLASSIAN_TOKEN`, var `JOBS_JIRA_URL` |
| `docs-drift.yml` | Mondays 06:17 UTC | Counts doc files changed since the last run's index (first run records a baseline). Job summary only. | nothing |
| `inbox-digest.yml` | weekdays 07:07 UTC | Lists what is waiting for you, in the job summary. | `JOBS_ATLASSIAN_TOKEN`, var `JOBS_JIRA_URL` |

GitHub schedules are UTC and can start late. Edit the `cron:` line for your time zone.

## Install a template into a repo

1. **Give the runner J.O.B.S** (once per repo, pick one):
   - **Release asset (default).** Build the artifact (`npm --prefix headless run pack`, from the J.O.B.S lab; see
     below), then publish `headless/dist/jobs-headless-linux-x64.tgz` and its `.sha256` as assets of a release
     in the repo. Every template downloads it with `gh release download` using the job token, checks the
     sha256, and unpacks it to `.jobs/`. To fetch from another repo's release, set the variable
     `JOBS_RELEASE_REPO` (the job token can read only public repos and its own).
   - **Vendored.** Copy `headless/dist/stage/` to `.jobs/` in the repo and commit it. The templates use it when
     `.jobs/jobs-headless` exists and skip the download. Do not vendor in a repo that takes pull requests from
     people you do not trust: a pull request could change `.jobs/`. Use the release asset there.
2. Copy the template file(s) into `.github/workflows/`.
3. Add the secrets and variables from the table (repo Settings, Secrets and variables, Actions).
4. Open a pull request, or start the workflow by hand (Actions tab, the workflow, "Run workflow").
   Scheduled workflows run only from the default branch.

## Required secrets

| Name | Kind | What it is |
|---|---|---|
| `COPILOT_GITHUB_TOKEN` | secret | A **fine-grained personal access token with the "Copilot Requests" permission**, owned by a personal account that has Copilot. Classic tokens (`ghp_...`) are not supported. This is how the Copilot CLI authenticates (E3). |
| `JOBS_ATLASSIAN_TOKEN` | secret | An Atlassian API token for the account that reads Jira. |
| `JOBS_JIRA_URL` | variable | Your Jira base URL. `JOBS_CONFLUENCE_URL` is optional. |
| `JOBS_RELEASE_REPO` | variable, optional | `owner/name` of the repo whose release holds the artifact. Defaults to this repo. |

Pull requests from forks get no secrets from GitHub. `pr-review-draft` then writes a note instead of a draft.
`secret-scan` and `docs-drift` need no secrets.

An alternative to the PAT, if your organisation allows it: add `copilot-requests: write` to the job's
`permissions:` and set `COPILOT_GITHUB_TOKEN: ${{ github.token }}` in the step env. That widens `permissions:`, so
the templates ship with the PAT.

## The one human step (E3)

Nobody has yet run the Copilot CLI inside a real Actions job (`the design notes`,
"First real run"). In a throwaway repo, with `COPILOT_GITHUB_TOKEN` set, run `npm i -g @github/copilot` and then
`copilot -p "Reply with the single word OK" -s --no-ask-user`, and record the output and the premium-request count.
Until that works, `pr-review-draft` and `story-check` will fail at the model call (the other three do not call a
model). The checklist section "Pipeline templates (E5)" in `HUMAN-CHECKLIST.md` has the full list.

## Safety, in every template

- **`permissions:` is minimal.** `contents: read` always. `pr-review-draft` adds `pull-requests: read` and
  `checks: write` (for the check run); `inbox-digest` adds `pull-requests: read`. No template has
  `pull-requests: write` or `contents: write`.
- **`concurrency`** and **`timeout-minutes: 15`** on the one job.
- **Output is cleaned** before it reaches the log: control characters removed, token-shaped text redacted, lines that
  start with `::` defused (they would be read as workflow commands), 60 KB cap. User-controlled values (PR title,
  branch, ticket input) reach the shell through `env:`, never pasted into the script.
- **Incident reports** go up as the `jobs-incident-reports` artifact on every run, pass or fail. The report format is the
  same as everywhere else.
- **Anything that writes** (for example a recipe whose action is `run-ticket`, compiled by the Automations panel)
  becomes a `workflow_dispatch`-only workflow with a required `approve` input and the job gated on it. It never has a
  `schedule:` or `pull_request:` trigger. None of these five templates writes.
- The kill switch, budget, mode lock and the guard are the sidecar's, unchanged. The Copilot CLI is called with no tool
  allowance, so a model call can only return text.

## What the runner fetches, and from where

`jobs-headless-linux-x64.tgz`: the launcher `jobs-headless`, `jobs.cjs` (the headless host bundled into one file, no
`npm install`), `jobs-core` (the linux-x64 sidecar) and `PACK.json`. It comes from the repo's own release or `.jobs/`
folder, over GitHub only. Two things are fetched from elsewhere, only by the templates that need them:
`npm install -g @github/copilot` (npm registry; `pr-review-draft`, `story-check`) and `astral-sh/setup-uv` plus
`uvx mcp-atlassian` (GitHub, then PyPI; the templates that read Jira). `secret-scan` and `docs-drift` touch nothing but
GitHub. The command is named `jobs-headless`, not `jobs`: `jobs` is a bash builtin and would shadow it.

## Building the artifact

`npm --prefix headless run pack` (or `node headless/scripts/pack.mjs`) cross-builds `jobs-core` for
`x86_64-unknown-linux-gnu`, bundles the host, and writes `headless/dist/`. On Windows it needs `cargo-zigbuild`, `zig` and
`rustup target add x86_64-unknown-linux-gnu`; the script applies the same space-in-path workarounds as
`scripts/package.mjs` (space-free `C:\jobs-target`, `C:\rustup-home` junction). On a Linux x64 machine it is a plain
`cargo build --release`. It refuses to pack a sidecar that contains this lab's paths.

If the cross-build cannot run on your machine, build it on a Linux runner instead: a workflow that checks out the
J.O.B.S repo, runs `cargo build --release -p jobs-core` with `actions/cache` on `~/.cargo` and `target`, runs
`node headless/scripts/pack.mjs --sidecar target/release/jobs-core`, and attaches the result to a release.

## Regenerating the templates

The YAML files here are generated by `extension/src/automations/workflowTemplates.ts`, on the same builder the
Automations panel uses to export a recipe. Edit that file, then `npm --prefix headless run gen-workflows`. A test fails if
a committed file differs from the generated one.

## Known limits

- `docs-drift` measures how many doc files changed since the previous weekly index, not whether the docs still match the
  code. The index lives in the Actions cache, which GitHub evicts after 7 days without use; the next run is a new baseline.
- `docs-drift` and `story-check --ticket KEY` are part of the CLI itself (`headless/src/behaviours.ts`, `headless/src/cli.ts`),
  so `headless/bin/jobs.mjs` and the packed `jobs-headless` run the same behaviours. `secret-scan` exits 4 when it finds a
  probable secret (the template reads the exit code, not the text).
- The Automations panel's other actions (`standup-summary`, `log-work`, `post-review`, `jira-write`) have no headless
  behaviour yet, so exporting a recipe for one is refused with that reason instead of producing a workflow the CLI would refuse.
