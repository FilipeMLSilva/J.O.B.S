// E5: the GitHub Actions pipeline templates. Rendered by the same builder the E7
// recipe compiler uses (workflow.ts: renderWorkflow, installSteps, the incident
// upload), so the safety floor is written once. `headless/scripts/gen-workflows.mjs`
// writes the results to headless/workflows/*.yml; a test fails if a committed file
// differs from what this module renders.
//
// Every template here is read-only. A template that wrote would have to be
// workflow_dispatch only, with a required `approve` input and the job gated on it
// (compileWorkflow does that for recipes whose action writes). None of these five
// is allowed a write permission except the check run in pr-review-draft.
// Free of `vscode`.

import {
  COPILOT_ENV,
  TRACKER_ENV,
  headlessEnv,
  incidentUploadStep,
  installSteps,
  renderWorkflow,
  type WfStep,
} from './workflow.js';

export interface WorkflowTemplate {
  /** File name under headless/workflows/ and, in a repo, under .github/workflows/. */
  file: string;
  /** The behaviours it runs, for the safety tests. */
  behaviours: string[];
  yaml: string;
}

const TIMEOUT_MINUTES = 15;

/** Shell that appends a sanitized result to the job summary. `$out` is the file the behaviour wrote. */
const SUMMARY_FENCED = (title: string): string => `{ echo '### ${title}'; echo; echo '~~~'; cat "$out"; echo '~~~'; } >> "$GITHUB_STEP_SUMMARY"`;

const checkout = (deep = false): WfStep => ({ name: 'Check out', uses: 'actions/checkout@v4', ...(deep ? { with: { 'fetch-depth': '0' } } : {}) });

// ---------------------------------------------------------------------------

function secretScan(): WorkflowTemplate {
  const run = [
    'set -uo pipefail',
    'diff="$RUNNER_TEMP/change.diff"',
    'out="$RUNNER_TEMP/secret-scan.txt"',
    'if [ "$GITHUB_EVENT_NAME" = "pull_request" ]; then',
    '  git diff "origin/$BASE_REF...HEAD" > "$diff"',
    'else',
    '  base="$BEFORE"',
    '  if ! git cat-file -e "$base^{commit}" 2>/dev/null; then base="$(git hash-object -t tree /dev/null)"; fi',
    '  git diff "$base" HEAD > "$diff"',
    'fi',
    'if [ ! -s "$diff" ]; then',
    '  echo "Nothing changed, nothing to scan." | tee "$out"',
    '  code=0',
    'else',
    '  set +e',
    '  jobs-headless run secret-scan --diff-file "$diff" > "$out"',
    '  code=$?',
    '  set -e',
    'fi',
    SUMMARY_FENCED('J.O.B.S secret scan'),
    'cat "$out"',
    // Exit 4 is the scan's own "a probable secret was found"; any other non-zero is a scan that did not run.
    'if [ "$code" -eq 4 ]; then',
    '  echo "::error::A probable secret was found in this change. The matched text is not shown; see the job summary."',
    '  exit 1',
    'fi',
    'if [ "$code" -ne 0 ]; then',
    '  echo "::error::The J.O.B.S secret scan did not run cleanly (exit $code)."',
    '  exit 1',
    'fi',
  ].join('\n');
  const yaml = renderWorkflow({
    header: [
      'J.O.B.S secret scan (E5). Scans the diff of a pull request, or of a push, for secret-shaped text.',
      'Fails the check when one is found. The matched text is never printed. Read-only: no model call, no write.',
      'Needs no secrets. Install: headless/workflows/README.md.',
    ],
    name: 'J.O.B.S secret scan',
    on: ['on:', '  pull_request:', '  push:'],
    permissions: { contents: 'read' },
    concurrency: { group: 'jobs-secret-scan-${{ github.ref }}', cancelInProgress: true },
    jobId: 'secret-scan',
    timeoutMinutes: TIMEOUT_MINUTES,
    steps: [
      checkout(true),
      ...installSteps({ model: false, tracker: false }),
      {
        name: 'Scan the change',
        env: headlessEnv('dev', { BASE_REF: '${{ github.base_ref }}', BEFORE: '${{ github.event.before }}' }),
        run,
      },
      incidentUploadStep(),
    ],
  });
  return { file: 'secret-scan.yml', behaviours: ['secret-scan'], yaml };
}

function prReviewDraft(): WorkflowTemplate {
  const draft = [
    'set -uo pipefail',
    'out="$RUNNER_TEMP/review-draft.md"',
    'key="$(printf \'%s\\n%s\\n\' "$PR_TITLE" "$HEAD_REF" | grep -oE \'[A-Z][A-Z0-9]+-[0-9]+\' | head -n 1 || true)"',
    'code=0',
    'if [ -z "$key" ]; then',
    '  echo "No ticket key (like ABC-123) in the PR title or branch name, so no draft was made." > "$out"',
    'elif [ -z "${COPILOT_GITHUB_TOKEN:-}" ]; then',
    '  echo "COPILOT_GITHUB_TOKEN is not available to this run (pull requests from forks get no secrets), so no draft was made." > "$out"',
    'else',
    '  set +e',
    '  jobs-headless run review-draft --repo "$REPO" --pr "$PR_NUMBER" --ticket "$key" > "$out"',
    '  code=$?',
    '  set -e',
    'fi',
    '{ echo "### J.O.B.S draft review (a draft: nothing was posted to the PR)"; echo; cat "$out"; } >> "$GITHUB_STEP_SUMMARY"',
    'if [ "$code" -ne 0 ]; then echo "::warning::The review draft did not complete (exit $code); see the job summary."; fi',
  ].join('\n');
  const publish = [
    'set -uo pipefail',
    '# One check run with the draft as its summary. This is the only thing the template writes: no review, no comment.',
    "node -e 'const fs = require(\"fs\"); const e = process.env; process.stdout.write(JSON.stringify({ name: \"J.O.B.S review draft\", head_sha: e.HEAD_SHA, status: \"completed\", conclusion: \"neutral\", output: { title: \"Draft review (not posted as a review)\", summary: fs.readFileSync(e.RUNNER_TEMP + \"/review-draft.md\", \"utf8\").slice(0, 60000) } }))' \\",
    '  | gh api --method POST "repos/$REPO/check-runs" --input -',
  ].join('\n');
  const yaml = renderWorkflow({
    header: [
      'J.O.B.S PR review draft (E5). Drafts a review of the pull request against its Jira ticket and shows the',
      'draft as a CHECK-RUN SUMMARY (and in the job summary). It never posts a PR review or a PR comment.',
      'The only write is the check run, which needs `checks: write`; there is no pull-requests or contents write.',
      'Needs: secret COPILOT_GITHUB_TOKEN (fine-grained PAT with "Copilot Requests"), secret JOBS_ATLASSIAN_TOKEN,',
      'variable JOBS_JIRA_URL. The ticket key is read from the PR title or branch name. Pull requests from forks get',
      'no secrets from GitHub, so they get a note instead of a draft. Install: headless/workflows/README.md.',
    ],
    name: 'J.O.B.S PR review draft',
    on: ['on:', '  pull_request:', '    types: [opened, synchronize, reopened]'],
    permissions: { contents: 'read', 'pull-requests': 'read', checks: 'write' },
    concurrency: { group: 'jobs-pr-review-draft-${{ github.event.pull_request.number }}', cancelInProgress: true },
    jobId: 'review-draft',
    timeoutMinutes: TIMEOUT_MINUTES,
    steps: [
      checkout(),
      ...installSteps({ model: true, tracker: true }),
      {
        name: 'Draft the review',
        env: headlessEnv('dev', {
          ...COPILOT_ENV,
          ...TRACKER_ENV,
          GH_TOKEN: '${{ github.token }}',
          REPO: '${{ github.repository }}',
          PR_NUMBER: '${{ github.event.pull_request.number }}',
          PR_TITLE: '${{ github.event.pull_request.title }}',
          HEAD_REF: '${{ github.head_ref }}',
        }),
        run: draft,
      },
      {
        name: 'Show the draft as a check-run summary',
        if: '${{ github.event.pull_request.head.repo.full_name == github.repository }}',
        continueOnError: true,
        env: { GH_TOKEN: '${{ github.token }}', REPO: '${{ github.repository }}', HEAD_SHA: '${{ github.event.pull_request.head.sha }}' },
        run: publish,
      },
      incidentUploadStep(),
    ],
  });
  return { file: 'pr-review-draft.yml', behaviours: ['review-draft'], yaml };
}

function storyCheck(): WorkflowTemplate {
  const run = [
    'set -uo pipefail',
    'out="$RUNNER_TEMP/story-check.md"',
    'if ! printf \'%s\' "$TICKET" | grep -Eq \'^[A-Z][A-Z0-9]+-[0-9]+$\'; then',
    '  echo "::error::The ticket input must look like ABC-123."',
    '  exit 1',
    'fi',
    'set +e',
    'jobs-headless run story-check --ticket "$TICKET" > "$out"',
    'code=$?',
    'set -e',
    SUMMARY_FENCED('J.O.B.S story check').replace("'### J.O.B.S story check'", '"### J.O.B.S story check: $TICKET"'),
    'cat "$out"',
    'exit "$code"',
  ].join('\n');
  const yaml = renderWorkflow({
    header: [
      'J.O.B.S story check (E5). Run it by hand with a ticket key; it checks the story against the docs and writes',
      'proposals to the job summary. Read-only: it never writes to Jira or Confluence. One model request.',
      'Needs: secret COPILOT_GITHUB_TOKEN, secret JOBS_ATLASSIAN_TOKEN, variable JOBS_JIRA_URL.',
      'Install: headless/workflows/README.md.',
    ],
    name: 'J.O.B.S story check',
    on: ['on:', '  workflow_dispatch:', '    inputs:', '      ticket:', '        description: "Jira ticket key, for example ABC-123"', '        type: string', '        required: true'],
    permissions: { contents: 'read' },
    concurrency: { group: 'jobs-story-check-${{ inputs.ticket }}', cancelInProgress: false },
    jobId: 'story-check',
    timeoutMinutes: TIMEOUT_MINUTES,
    steps: [
      checkout(),
      ...installSteps({ model: true, tracker: true }),
      {
        name: 'Check the story',
        env: headlessEnv('po', { ...COPILOT_ENV, ...TRACKER_ENV, TICKET: '${{ inputs.ticket }}' }),
        run,
      },
      incidentUploadStep(),
    ],
  });
  return { file: 'story-check.yml', behaviours: ['story-check'], yaml };
}

function docsDrift(): WorkflowTemplate {
  const run = [
    'set -uo pipefail',
    'out="$RUNNER_TEMP/docs-drift.txt"',
    'set +e',
    'jobs-headless run docs-drift > "$out"',
    'code=$?',
    'set -e',
    SUMMARY_FENCED('J.O.B.S docs drift'),
    'cat "$out"',
    'exit "$code"',
  ].join('\n');
  const yaml = renderWorkflow({
    header: [
      'J.O.B.S docs drift (E5), weekly. Compares the repo docs with the docs index kept from the last run and reports',
      'how many doc files changed since then (the first run records the baseline). The index is kept in the Actions',
      'cache, not in the repo. Read-only: no model call, no write to the repo. Needs no secrets.',
      'GitHub schedules are UTC and can start late; the cron below is Monday 06:17 UTC.',
      'Install: headless/workflows/README.md.',
    ],
    name: 'J.O.B.S docs drift',
    on: ['on:', '  schedule:', '    - cron: "17 6 * * 1"', '  workflow_dispatch:'],
    permissions: { contents: 'read' },
    concurrency: { group: 'jobs-docs-drift', cancelInProgress: false },
    jobId: 'docs-drift',
    timeoutMinutes: TIMEOUT_MINUTES,
    steps: [
      checkout(),
      ...installSteps({ model: false, tracker: false }),
      {
        name: 'Restore the docs index from the last run',
        uses: 'actions/cache@v4',
        with: { path: '${{ runner.temp }}/jobs-storage/docs-index.json', key: 'jobs-docs-index-${{ github.run_id }}', 'restore-keys': 'jobs-docs-index-' },
      },
      { name: 'Measure the drift', env: headlessEnv(undefined), run },
      incidentUploadStep(),
    ],
  });
  return { file: 'docs-drift.yml', behaviours: ['docs-drift'], yaml };
}

function inboxDigest(): WorkflowTemplate {
  const run = [
    'set -uo pipefail',
    'out="$RUNNER_TEMP/inbox.txt"',
    'set +e',
    'jobs-headless run inbox > "$out"',
    'code=$?',
    'set -e',
    SUMMARY_FENCED('J.O.B.S inbox digest'),
    'cat "$out"',
    'exit "$code"',
  ].join('\n');
  const yaml = renderWorkflow({
    header: [
      'J.O.B.S inbox digest (E5), weekdays. Lists what is waiting for you (assigned tickets, PRs to review) in the job',
      'summary. Read-only: no model call, nothing is posted anywhere. Weekdays at 07:07 UTC (GitHub schedules are UTC',
      'and can start late); edit the cron for your time zone.',
      'Needs: secret JOBS_ATLASSIAN_TOKEN, variable JOBS_JIRA_URL. Install: headless/workflows/README.md.',
    ],
    name: 'J.O.B.S inbox digest',
    on: ['on:', '  schedule:', '    - cron: "7 7 * * 1-5"', '  workflow_dispatch:'],
    permissions: { contents: 'read', 'pull-requests': 'read' },
    concurrency: { group: 'jobs-inbox-digest', cancelInProgress: false },
    jobId: 'inbox-digest',
    timeoutMinutes: TIMEOUT_MINUTES,
    steps: [
      checkout(),
      ...installSteps({ model: false, tracker: true }),
      { name: 'Build the digest', env: headlessEnv(undefined, { ...TRACKER_ENV, GH_TOKEN: '${{ github.token }}', JOBS_REPO: '${{ github.repository }}' }), run },
      incidentUploadStep(),
    ],
  });
  return { file: 'inbox-digest.yml', behaviours: ['inbox'], yaml };
}

export function renderTemplates(): WorkflowTemplate[] {
  return [prReviewDraft(), secretScan(), storyCheck(), docsDrift(), inboxDigest()];
}
