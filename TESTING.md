# Testing J.O.B.S

**Found a bug? Add a regression test first.** Write the test that fails on the
bug, watch it fail, then fix the code. The test goes in the `regression/` folder
of the place that owns the code (below), in the file for its area, with a comment
naming the finding.

## Prerequisites

- Node 20 or newer and npm.
- A Rust toolchain (stable). `cargo test` builds the sidecar the TypeScript
  tests talk to.
- git (many tests build throwaway repositories).
- Nothing else for the default suites: no Jira, GitHub, ServiceNow or Copilot
  account is used. The tests run against recorded contracts and stand-ins.

Install the dependencies once:

```
(cd extension && npm ci)
(cd headless && npm ci)
```

## Where tests run

- **Local is the gate plus targeted real-window runs.** The gate is typecheck, unit tests and headless tests; `node --test` runs the test files in parallel (by file), so it stays fast. For a real window, run only what you changed: `node scripts/e2e-vscode.mjs --only F07,F09` (one real window at a time).
- **The full E2E suites run in CI**, workflow `.github/workflows/e2e.yml`, started by each release tag `vX.Y.Z` (or by hand: Actions > e2e > Run workflow, `gh workflow run e2e.yml --ref <ref>`). One job per suite (M-suite, PO dark, PO light, cockpit, portfolio), each on its own Windows runner, `--screen primary`; the reports and screenshots are uploaded as artifacts.
- **Release first, E2E as the double check.** When work is done and its targeted tests pass, the build ships at once as `X.Y.Z` (Distributions, git tag `vX.Y.Z`, GitHub release) for use. The tag starts the CI e2e run on that version. If it fails, the run's reports name the failing places; they are fixed and ship as the next patch, `X.Y.(Z+1)`.
- **A full local run needs `--full`**, and only when you really mean it. Without `--only`, a single part, `--full` or `CI`, `e2e-vscode`, `e2e-ui`, `e2e-all` and `e2e-v2` refuse to start and say so (`extension/scripts/e2e/fullGuard.mjs`).

## Kinds of test, where they live, how to run them

| Kind | Place | Command |
|---|---|---|
| Unit tests, private access | `#[cfg(test)]` blocks beside the Rust code; `src/**/*.test.ts` beside the TypeScript | `cargo test -p <crate>`; `npm test` in `extension/` |
| Public-API tests | `<crate>/tests/*.rs` | `cargo test -p <crate>` |
| Regression and edge cases, Rust | `<crate>/tests/regression/main.rs` plus one file per area | `cargo test -p <crate> --test regression` |
| Regression and edge cases, extension | `extension/test/regression/<area>.test.ts` | `npm test` in `extension/` |
| Regression and edge cases, headless | `headless/test/regression/<area>.test.ts` | `npm test` in `headless/` |
| Recorded contracts | `contracts/*.jsonl`, replayed by `extension/src/contracts` | `npm run test:contracts` in `extension/` |
| End to end with stand-ins | `sandbox/scenarios/<id>/`, `sandbox/standins.test.mjs`, `sandbox/runner.test.mjs` | `node sandbox/run.mjs <id>`, `--fast` or `--all` |
| End to end, real VS Code window (needs a desktop; not part of `verify`; runs in the e2e workflow) | `extension/scripts/e2e-vscode.mjs`, `extension/scripts/e2e/` | `npm run e2e:vscode` in `extension/` |
| Mutation (separate, slower) | `mutation/` (config and `modules.json`) | `cargo run -q -p jobs-core -- mutation [--rust \| --ts] [--module <id>]`; needs `cargo install cargo-mutants` |
| Everything that gates a change | all of the above except mutation and the slow scenarios | `cargo run -q -p jobs-core -- verify` (or `bash jobs verify`, `.\jobs.ps1 verify`) |

`verify` runs fmt, clippy, the whole Rust workspace, the lint and package scan,
the TypeScript typecheck (including `extension/test` and `headless/test`), the
build and tests, the contracts replay, the stand-in self-tests and the fast
sandbox scenarios, and exits non-zero if any fails. Each check prints `[PASS]` or
`[FAIL]`, and a failing check's output is shown inline.

The CI workflow (`.github/workflows/ci.yml`) runs `cargo test --workspace`, the
typecheck and `npm test` (the extension suite, then the headless suite) on
Windows, macOS and Linux, then builds the VSIX for the two packaged targets.

## The green-test stamp

`npm test` in `extension/` writes a stamp when both suites pass
(`target/test-stamp/npm-test.json`, or under `JOBS_DATA_DIR`). It holds a content
hash of everything that can change a result. `verify` skips its TypeScript test
and contracts steps only when a green stamp matches the tree, and says so;
`verify --fresh` never reuses. A release is decided by `verify --fresh`.

`npm run test:changed` is an inner-loop helper only: it runs the tests a change
can affect and prints every choice. It never replaces the full run.

## Where test data goes: `JOBS_DATA_DIR`

Tests make many throwaway folders. `JOBS_DATA_DIR` is an optional environment
variable that moves them (and mutation build output) to another drive. Unset,
everything stays in the system temp folder and the repository's `target/`.

Tests must not leave folders behind, even when they fail: Rust helpers register
their temp dirs with `scratch_register`, and the TypeScript runners preload
`scripts/test-tmp-sweep.mjs`, which removes every temp folder the process made.

## Rules

- A regression `main.rs` is a plain list of `mod` lines. One area per file.
- Mutation-killing tests are named `mutation_<area>.rs` or
  `mutation_<area>.test.ts`. Edit them only to kill a mutant.
- Tests clear the tracker token variables (`extension/src/testEnv.ts`) and never
  touch the real home folder or the real store.
- Invented data only: project key `ABC`, host `ghe.example.test`, repository
  `acme/widget-api`. Never paste a real ticket, host, person or token into a
  fixture.
- Anything that needs git creates its own throwaway repository.
- The sandbox runner gives each scenario a hard time limit (`timeoutSec` in
  `scenario.json`, default 120 s, 600 s when `slow`).
- One test run at a time on a small machine: do not raise test concurrency.

## Platform notes

The suites are meant to pass on Windows, macOS and Linux. Known gaps are listed
under "Platform notes" in the README. The real-window end-to-end rigs and the
cross-compile packaging path were written on Windows.
