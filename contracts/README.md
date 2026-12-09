# Recorded contracts

Every bug found on the work Mac sat at an external boundary that our own mocks shared. These files are what the
outside world really says, and `./jobs verify` replays the extension's real clients against them. A deliberately wrong
client (Content-Length framing for MCP, a `host/Repo` read as owner/repo) must fail.

## Format

JSONL. A tape is one header line, then one line per interaction. A file may hold several tapes.

- Boundaries: `gh`, `mcp-atlassian`, `copilot-lm`.
- `provenance`: `"spec"` (seeded from a primary source, with its URLs in `sources`) or `"recorded"` (captured at work,
  scrubbed as it was written).
- `gh`: `request.argv`, `response.stdout/stderr/exitCode`, `timingMs`. An argv element `*` matches any one argument.
- `mcp-atlassian`: `request.raw` and `response.raw` are the exact JSON-RPC lines (newline-delimited, one message per
  line). A notification has `response.raw` of `""`.
- `copilot-lm`: `request.op` (`listModels` or `sendRequest` with the prompt) and the models or text returned.

The seeds (`*.seed.jsonl`) stand in until a real recording exists. When a recorded tape for a boundary is added, it is
validated and replayed verbatim too.

## Record at work

1. In VS Code at work run **J.O.B.S: Record contracts**. It is read-only: `gh --version`, `gh auth status`,
   `gh repo view <jobs.repo>`, the MCP `initialize`, `tools/list`, `jira_get_all_projects` and one `confluence_search`,
   and one `vscode.lm` request.
2. Optionally type company words to hide (product or team names). Hosts, orgs, repo names, emails, ticket keys, tokens
   and account names are found automatically and become stable placeholders such as `host-1.example.invalid`.
3. Read the scrubbed file that opens. If it still holds anything company-specific, close it, add the word and run the
   command again. The command refuses to save a file its own re-scan flags.
4. Choose Save and carry `jobs-contracts-recorded-<date>.jsonl` home. Nothing is sent anywhere.

## Import

Copy the file into this folder (`contracts/`) and run `./jobs verify`. Rename it by boundary if you like, for example
`gh.recorded.jsonl`; a file may keep all three tapes. Check it in only after reading it once more.

## Data Center shapes

`mcp-atlassian.seed.jsonl` also carries Jira/Confluence **Data Center** answers (`jira-get-issue-dc`, `jira-search-dc`,
`confluence-get-page-dc`, keys like `EXAMPLE-1`): `fields` is one comma-separated string, and issues are flat (`summary`, `description`,
`status`, `labels` at the top level, not under `fields`). They are spec seeds taken from the earlier tool's field run with placeholder
data, and are replaced by a recording from work as soon as one is imported.
