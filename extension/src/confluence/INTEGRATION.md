# Confluence integration - edits (items 1-9 APPLIED 2026-10-28; see lab HANDOVER.md)

Everything under `extension/src/confluence/`, `headless/src/confluence.ts`, `headless/test/regression/confluence_*.test.ts`,
`sandbox/lib/confluenceRest.mjs`, `sandbox/servers/confluence-dc.mjs` and the `extension/THIRD-PARTY-NOTICES` entry is done and green.
The module works NOW when called directly (`runConfluence`, `createConfluenceClient`). The edits below make it reachable from `jobs`,
the editor settings and the wizard. None of them is needed for the tests that exist; each is small. Verified against the tree as of 2026-10-28
(after the 113-file patch landed: `config.ts` already has `confluenceUrl`).

Checklist (in order):

- [ ] 1. `headless/src/cli.ts` - dispatch `jobs confluence ...` and add the usage text
- [ ] 2. `headless/src/config.ts` - add `confluenceSpaces` (the URL field `confluenceUrl` already exists)
- [ ] 3. `extension/package.json` - settings `jobs.confluence.url|email|spaces|allowWrite`, commands `setToken` / `whoami`
- [ ] 4. Editor wiring - `vsCodeConfluence` + `registerConfluenceCommands` where `vsCodeJira` is wired (`inbox/panel.ts`)
- [ ] 5. Live reload - a changed `jobs.confluence.*` setting or the stored secret resets the client
- [ ] 6. SecretStorage key `jobs.secret.confluence-token` - recognise it in the credential listener
- [x] 7. Wizard - 2.4.3: its own Confluence step, proved by this client only (see section 7)
- [ ] 8. Resilience - a `confluence` episode service and four report kinds (otherwise reports are filed under `jira_*`)
- [ ] 9. `testEnv.ts` - clear `JOBS_CONFLUENCE_PAT` / `JOBS_CONFLUENCE_EMAIL` like the other tracker variables
- [ ] 10. Nothing needed: allow-list, provenance guard, `jobs verify` (reasons below)

## 1. `headless/src/cli.ts`

Add the import next to the Jira one:

```ts
import { CONFLUENCE_USAGE, isConfluenceVerb, runConfluence } from './confluence.js';
```

Add `${CONFLUENCE_USAGE}` after `${JIRA_USAGE}` in `USAGE`, and the dispatch block after the `isJiraVerb` block (same shape):

```ts
  if (isConfluenceVerb(verb)) {
    try {
      const result = await runConfluence(name, args, loadConfig({ file: configFile, env }), env);
      out(result.text);
      return result.exitCode;
    } catch (err) {
      console.error(`jobs: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
```

Then re-point `headless/test/regression/confluence_cli.test.ts` `run()` at `main(args, env, {}, out)` exactly as `jira_cli.test.ts` does
(today it calls `runConfluence` directly with the same arguments `cli.ts` will pass; the assertions do not change).
`--json` and `--allow-write` are switches that `runConfluence` takes out of the argument list itself, so `cli.ts` needs no special handling.

## 2. `headless/src/config.ts`

`confluenceUrl` is already there (`jobs.headless.confluenceUrl`). Add the spaces, which `jobs confluence test` checks are visible:

```ts
  // interface HeadlessConfig, next to confluenceUrl:
  confluenceSpaces?: string[];
  // loadConfig, next to confluenceUrl:
  confluenceSpaces: asString(get('jobs.confluence.spaces'))?.split(',').map((s) => s.trim()).filter(Boolean),
```

(If the config file may carry a real array, use the same list helper other fields use; `runConfluence` reads `config.confluenceSpaces` through a
cast today and works without this edit, `test` just checks no spaces.)

## 3. `extension/package.json`

Commands (`contributes.commands`):

```json
{ "command": "jobs.confluence.setToken", "title": "J.O.B.S: Set Confluence token" },
{ "command": "jobs.confluence.whoami", "title": "J.O.B.S: Test the Confluence connection" }
```

Settings (`contributes.configuration.properties`; pick `order` values to follow `jobs.jira.*`):

```json
"jobs.confluence.url": {
  "type": "string", "title": "Confluence address", "default": "",
  "pattern": "^(https?://[^ ]+)?$",
  "markdownDescription": "Your Confluence address, including any context path, like `https://confluence.example.com` or `https://example.com/confluence` (Cloud: `https://example.atlassian.net`). J.O.B.S talks to Confluence's REST API directly (no extra program). Must be HTTPS. Store the personal access token with **J.O.B.S: Set Confluence token**. If Confluence answers with a web page instead of data, the address is wrong (often a missing context path) or a proxy or sign-in page is in the way."
},
"jobs.confluence.email": {
  "type": "string", "title": "Confluence account email (Cloud only)", "default": "",
  "markdownDescription": "This is the sign-in type. Leave empty for Confluence Data Center and Server: the personal access token is sent as a Bearer token. Fill it in only for Confluence Cloud: J.O.B.S then sends your email and the API token as a basic sign-in."
},
"jobs.confluence.spaces": {
  "type": "array", "items": { "type": "string", "pattern": "^[~A-Za-z0-9_-]{1,255}$" }, "default": [],
  "markdownDescription": "The space keys J.O.B.S looks in for documentation (PO mode research, the connection test). Empty means every space the token can see."
},
"jobs.confluence.allowWrite": {
  "type": "boolean", "default": false, "title": "Allow J.O.B.S to write to Confluence",
  "markdownDescription": "Off by default: J.O.B.S only reads Confluence. When on, it may create pages, update pages and add comments (never delete anything). Every write carries the `Written by J.O.B.S` provenance marker."
}
```

The "auth type" is the email field: empty = Bearer PAT (Data Center), filled = Basic email+token (Cloud). No separate enum is needed;
if one is wanted for the wizard UI, derive it from `*.atlassian.net`.

## 4. Editor wiring

Where the Jira client is built for the panels (`extension/src/inbox/panel.ts` lines ~135-136, and `devagent/pipeline/host.ts` ~310 when a feature needs it):

```ts
import { registerConfluenceCommands, vsCodeConfluence } from '../confluence/vscodeConfluence.js';
// ...
const confluence = vsCodeConfluence(context, (line) => console.log(line));
registerConfluenceCommands(context, confluence);
```

`vscodeConfluence.ts` reads `jobs.confluence.url|email|allowWrite|spaces` and builds the client from SecretStorage, `http.proxy` and `http.proxyStrictSSL`
the way `vsCodeJira` does. `configuredSpaces()` is exported for the wizard and PO mode.

## 5. Live reload (`extension/src/live/reload.ts`, `reloadVscode.ts`, `liveSettings.ts`)

- `reloadVscode.ts` `ReloadPorts`/hub: add an optional `confluence?: { reset(): void }` and call `contributeReload({ confluence: client })` in `vsCodeConfluence`
  right after the client is created (as `vsCodeJira` does for `jira`).
- `reload.ts` line ~29: `add('jira', 'jobs.jira');` -> add a sibling `add('confluence', 'jobs.confluence');` with a new `ChangeKind` `'confluence'` whose handler calls
  `ports.confluence?.reset()`. Add the matching case to `liveSettings.ts` if it lists keys.

## 6. SecretStorage key

`jobs.secret.confluence-token` (constant `CONFLUENCE_SECRET_KEY` in `confluence/credentials.ts`). It is written by `jobs.confluence.setToken` and read by the
credential chain after `JOBS_CONFLUENCE_PAT` / `JOBS_CONFLUENCE_TOKEN`. In `reload.ts` line ~39 ("which credential a SecretStorage key is") add that key as a
Confluence secret that triggers the reset above. It is a separate key from `jobs.secret.atlassian-token` on purpose: a Jira PAT is not valid for Confluence
on Data Center.

2.4.3: the setup wizard's Confluence step stores a separate Confluence token under this very key (its vault keeps `jobs.secret.<id>`, id `confluence-token`).
"Same token as Jira" stores nothing for Confluence: the `secret` source reads `jobs.secret.confluence-token`, then the key wizards up to 2.4.2 used
(`jobs.secret.atlassian-confluence-token`), then the Jira token (`jobs.secret.atlassian-token`). Nothing is copied, so a renewed Jira token is used at once;
on Data Center a Jira PAT is refused with a 401 that says to store a Confluence token. A change of the Jira token resets the Confluence client too.

## 7. Wizard

**2.4.3 (applied, supersedes the paragraph below):** the wizard has a Jira step and a Confluence step (STEP_IDS: ... github, jira, confluence, itsm, budget, ...).
Confluence is proved ONLY by this client, exactly like Jira: `proveConfluenceAt` (`wizardStep.ts`) runs in the step's Connect, in Verify and in the Setup
agent's `jobsSetupVerify`. A saved address that is a wrong address (a web page, a not-found, or a redirect: `ConfluenceRedirectError`, which names the
`Location` and suggests the `/confluence` context path) is tried with the context path; one that answers is saved to `jobs.confluence.url` and the row
says "Confluence answers at <corrected>, not at <saved>. The corrected address is saved." An empty address is proposed from the Jira one
(`https://site.example.test/jira` gives `https://site.example.test/confluence`). The `uvx mcp-atlassian` connector is gone from the wizard: no uv step, nothing written to
`<globalStorage>/mcp.json`, and an old `atlassian` entry there is migrated out (`wizard/legacyConnector.ts`: its JIRA_URL / CONFLUENCE_URL fill
`jobs.jira.url` / `jobs.confluence.url` when those are empty, then the entry is removed). A chat reads Confluence through the read-only
`jobs_confluenceSearch` / `jobs_confluenceRead` tools (`lmtools/atlassianTools.ts`).

The original plan, for the record: in `wizard/engine.ts` (imports `./jiraStep.js` at line 39) and `wizard/setupInspect.ts`: import from `../confluence/wizardStep.js`
`detectConfluenceContext` (tries the address, then `<address>/confluence`) and `proveConfluence` (`ProofResult` with `proofId: 'confluence-list-spaces'`),
and call them in the Atlassian step beside `detectJiraContext` / `proveJira`, with a `ConfluenceFor = (url) => createConfluenceClient({ url: () => url, secrets, ... })`
made by the host like `JiraFor`. Save the corrected address to `jobs.confluence.url`. Ask once, on the same step, whether J.O.B.S may write to Confluence
(`jobs.confluence.allowWrite`, default No). The existing MCP-based probe (`wizard/atlassianProbe.ts`) can stay: it covers the connector; this covers the REST client.

## 8. Resilience / episodes

Today `EpisodeReporter('jira')` is used by the Confluence client and files `jira_*` reports. To separate them:

```ts
// extension/src/github/episodes.ts
export type EpisodeService = 'jira' | 'github' | 'confluence';
// extension/src/resilience/report.ts, in RESILIENCE_KINDS after 'jira_access':
  'confluence_transient',
  'confluence_rate_limit',
  'confluence_html',
  'confluence_access',
```

Then in `confluence/client.ts` and `confluence/factory.ts` change `new EpisodeReporter('jira')` to `new EpisodeReporter('confluence')` (one line each; the
factory line carries a comment saying so). Any exhaustive test of `RESILIENCE_KINDS` (grep `jira_access` in tests) needs the four names added.

## 9. `extension/src/testEnv.ts`

`JOBS_CONFLUENCE_TOKEN` is already cleared (pattern `JOBS_.*TOKEN`). Add the others to `TRACKER_TOKEN_VARS`:

```ts
export const TRACKER_TOKEN_VARS = ['JIRA_PERSONAL_TOKEN', 'CONFLUENCE_PERSONAL_TOKEN', 'JOBS_ATLASSIAN_TOKEN', 'JOBS_CONFLUENCE_TOKEN', 'JOBS_CONFLUENCE_PAT'] as const;
```

(The tests set what they need after importing `testEnv`, as `jira_cli.test.ts` does.)

## 10. Nothing to do

- **Allow-list (`live/allowList.ts`)**: it guards commands run through `CommandRunner` (`gh`, `git`). The Jira REST client has no entry there and neither does this one:
  it makes HTTPS calls through the shared `HttpClient`, never a subprocess. No entry is needed. The write policy lives in the client: `allowWrite()` false
  refuses before any request; the CLI additionally requires `--allow-write`.
- **Provenance guard (`provenance/provenance.guard.test.ts`)**: passes already (2 tests, run after this module landed): `client.ts` imports the provenance module and routes
  every body through `markWrite`.
- **`jobs verify`** (`jobs.ps1` -> `ensure-deps` + `golden-gate`): it does not run the TypeScript suites. The suites are picked up by the existing globs of `npm test`
  (`extension: src/**/*.test.ts`, `headless: test/**/*.test.ts`), so `confluence_cli.test.ts`, `confluence_parity.test.ts` and `src/confluence/*.test.ts` already run there.
  If a `jobs verify` step for live connectivity is wanted later, it is `jobs confluence test --json` (exit 0 when address, token and spaces all work).
- **Packaging**: `extension/THIRD-PARTY-NOTICES` already carries the confluence-cli MIT notice (done). No dependency was added.

## Reference

- CLI verbs: `test spaces search view children comments attachments research` (reads) and `create update comment` (writes, need `--allow-write`). No delete verb, no delete method.
- Env: `JOBS_CONFLUENCE_URL`, `JOBS_CONFLUENCE_PAT` (Bearer), `JOBS_CONFLUENCE_EMAIL` + `JOBS_CONFLUENCE_TOKEN` (Basic, Cloud). HTTPS only except localhost.
- JSON: success `{view: "confluence-<verb>", ...}`; failure `{error, code}` with `code` one of `AUTH_FAILED | NOT_FOUND | VALIDATION | API_ERROR | NETWORK`; exit 0 / 1.
- Errors: every `Confluence*Error` class extends its Jira twin (`jira/errors.ts`) and has `.code`; `confluenceErrorCode(err)` maps any error.
- 2.3.0 PO mode: `researchPages(reader, refs)` / `researchSearch(reader, {query, space})` from `confluence/research.ts` return pages with `id, title, url, version, spaceKey, text, flags, citation, fenced`.
  `ResearchSourceId` (`research/sources.ts`) has no Confluence member yet; add `'confluence'` there when the research step consumes these pages as `ResearchBlock`s.
- Sandbox: `node sandbox/servers/confluence-dc.mjs` (prints `{url, pat}`), fault knobs `CONFLUENCE_REST_HTML|EXPIRED|CONFLICT|CONTEXT_PATH|DELAY_MS`.
