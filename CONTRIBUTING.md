# Contributing to J.O.B.S

Thanks for being here. J.O.B.S is a cockpit inside VS Code with a Rust sidecar, and
help of any size is welcome: a typo, a clearer error message, a test, a bug fix, an idea.

## Ways to help

- Report a bug or a rough edge (use the issue templates).
- Suggest a feature or a better wording.
- Improve the docs: README, `extension/media/docs/`, `TESTING.md`.
- Add a missing regression test, or a fixture for a tracker behaviour you have seen.
- Fix a bug or pick up an open issue. For anything big, open an issue first so we can agree on the shape.

## Set up

You need Node 20 or newer, a stable Rust toolchain and git. No Jira, GitHub, ServiceNow or Copilot account is needed for the tests.

```
git clone https://github.com/FilipeMLSilva/J.O.B.S.git
cd J.O.B.S
cargo build --workspace
cargo test --workspace            # Rust crates, including the sidecar
(cd extension && npm ci)          # extension dependencies
(cd headless && npm ci)           # headless dependencies
(cd extension && npm run typecheck && npm test)   # TypeScript checks, extension and headless tests
```

To try the extension: `cd extension && npm run build`, then open `extension/` in VS Code and start an Extension Development Host (F5 or Run > Start Debugging). To run one test file: `node --import tsx --import ./src/testEnv.ts --test src/path/to/file.test.ts` from `extension/`. More detail is in [TESTING.md](TESTING.md).

## How a pull request goes

1. Fork the repository and create a branch from `main`.
2. Make your change. A bug fix starts with a test that fails on the bug, then the fix.
3. Run the tests above locally.
4. Open a pull request and fill in the template.
5. The `ci` and `e2e` checks run on your pull request and must be green.
6. A maintainer reviews it, may ask for changes, and merges it once it is approved.

`main` is protected: every change, including the maintainers', goes through a pull request and a review.

## Good first contributions

- A test for an edge case in a Rust crate's `tests/regression/` folder.
- A clearer error or consent-card wording in the extension, with its test updated.
- A fix or addition in `extension/media/docs/` (setup steps, known limitations).
- A new recorded fixture under `contracts/` for a tracker response shape.

## Security

Please do not open a public issue for a vulnerability. Report it privately through the repository's Security tab ("Report a vulnerability"); see [SECURITY.md](SECURITY.md).

## Keep it clean

No real names, hostnames, tokens, ticket keys or local paths in code, tests, fixtures or docs: use obvious placeholders such as `example.test` and `ABC-123`.

By contributing you agree your work is released under the MIT licence in [LICENSE](LICENSE).
