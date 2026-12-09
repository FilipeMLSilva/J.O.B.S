//! Deterministic error-kind -> suspected-cause mapping (the design notes
//! B7: "a 'suspected cause' section that is deterministic, from error kind
//! to known causes. No model calls."). A plain lookup table, same shape as
//! `jobs-guard::secrets`'s `TOKEN_PATTERNS` — total (every `error_kind`
//! resolves to *something*, via the `"unknown"` fallback row) rather than
//! partial, so a report is never missing this section.
//!
//! Wiring note for the later dispatch that calls into pipeline failure
//! paths: `error_kind` is a stable, short identifier — `dev::pipeline`'s
//! `PipelineOutcome::Failed { stage, reason }` and `CodingAgentError`/
//! `GitInspectorError`/`TicketSourceError`'s variants are the natural
//! source for it once that dispatch classifies each into one of the rows
//! below (or adds a new one). This crate does not import `jobs-pipeline`
//! itself, so that classification is the calling code's job, not this
//! module's.

pub struct SuspectedCause {
    pub summary: String,
    pub likely_causes: Vec<String>,
}

const UNKNOWN_KIND: &str = "unknown";

struct CauseRow {
    error_kind: &'static str,
    summary: &'static str,
    likely_causes: &'static [&'static str],
}

const CAUSE_TABLE: &[CauseRow] = &[
    CauseRow {
        error_kind: "sidecar_timeout",
        summary: "The Rust sidecar did not respond within its expected window.",
        likely_causes: &[
            "The sidecar process hung or was blocked on a long-running call.",
            "The stdio pipe between the extension and the sidecar was closed unexpectedly.",
            "The host machine was under enough load that the sidecar was starved of CPU time.",
        ],
    },
    CauseRow {
        error_kind: "sidecar_crash",
        summary: "The sidecar process exited unexpectedly.",
        likely_causes: &[
            "An unhandled panic inside jobs-core.",
            "The process was killed by the OS (e.g. out-of-memory) or by the user.",
            "A dependency the sidecar links against failed to load.",
        ],
    },
    CauseRow {
        error_kind: "bridge_frame_error",
        summary: "A JSON-RPC frame over the stdio bridge could not be parsed or was out of protocol.",
        likely_causes: &[
            "A version mismatch between the extension and the sidecar binary.",
            "The stdio stream was corrupted by something else writing to it.",
            "A malformed message was sent by one side after a partial failure elsewhere.",
        ],
    },
    CauseRow {
        error_kind: "mcp_unreachable",
        summary: "An MCP server (Jira, Confluence, or another integration) could not be reached.",
        likely_causes: &[
            "The MCP server process was not running or failed to start.",
            "Network access to the MCP endpoint was blocked.",
            "Authentication to the MCP server expired or was revoked.",
        ],
    },
    CauseRow {
        error_kind: "copilot_unavailable",
        summary: "The `vscode.lm` Copilot model API did not return a usable completion.",
        likely_causes: &[
            "Copilot Chat is not signed in or its license lapsed.",
            "The user has not granted this extension consent to use Copilot models.",
            "The requested model is temporarily unavailable or rate-limited.",
        ],
    },
    CauseRow {
        error_kind: "model_refused",
        summary: "The model declined to complete the request rather than the call failing to transport.",
        likely_causes: &[
            "The prompt tripped a content or safety policy on the model's side.",
            "The request shape does not match what the configured model accepts.",
        ],
    },
    CauseRow {
        error_kind: "coding_agent_assign_failed",
        summary: "Assigning the ticket to the coding agent failed before any run started.",
        likely_causes: &[
            "The coding agent is not enabled on the target repository.",
            "The plan or ticket payload was rejected by the coding agent's API.",
            "A permissions or quota limit on the coding agent was hit.",
        ],
    },
    CauseRow {
        error_kind: "coding_agent_poll_timeout",
        summary: "The coding agent never reached a terminal state within the poll budget.",
        likely_causes: &[
            "The coding agent run is still genuinely in progress and needs more time.",
            "The coding agent silently stalled without reporting a failure.",
        ],
    },
    CauseRow {
        error_kind: "coding_agent_reported_failure",
        summary: "The coding agent itself reported that its run failed.",
        likely_causes: &[
            "The ticket's requirements could not be satisfied by the agent.",
            "The agent hit an error in the target repository (build failure, missing permissions).",
        ],
    },
    CauseRow {
        error_kind: "git_verify_mismatch",
        summary: "The coding agent's claim of a finished PR did not match what git independently shows.",
        likely_causes: &[
            "The claimed branch does not exist.",
            "The branch exists but has no commits.",
            "The diff does not touch every file the plan named.",
        ],
    },
    CauseRow {
        error_kind: "secret_detected_blocked_pr",
        summary: "A pre-PR secret scan found something credential-shaped and blocked the write.",
        likely_causes: &[
            "A real credential was committed by the coding agent's change.",
            "Generated or test fixture content merely looks credential-shaped (a false positive worth confirming).",
        ],
    },
    CauseRow {
        error_kind: "mode_gate_refusal",
        summary: "An action was refused by the Dev/PO mode gate.",
        likely_causes: &[
            "A dev-only tool was attempted while in PO mode, or vice versa.",
            "A mode switch was attempted while a task was still running.",
        ],
    },
    CauseRow {
        error_kind: "network_lint_violation",
        summary: "The build-time no-network lint found a disallowed network call or dependency.",
        likely_causes: &[
            "New code introduced a direct network call outside `vscode.lm`.",
            "A new Cargo or npm dependency pulled in a banned network crate/package transitively.",
        ],
    },
    CauseRow {
        error_kind: "wizard_step_failed",
        summary: "A setup wizard step could not complete.",
        likely_causes: &[
            "A probed file location or setting did not exist on this VS Code install.",
            "A required external tool (gh, uvx, Copilot) was not available.",
            "The user declined or cancelled the step.",
        ],
    },
    CauseRow {
        error_kind: "record_store_io_error",
        summary: "The local record store could not be read or written.",
        likely_causes: &[
            "The extension's global storage directory is missing or not writable.",
            "Disk space or filesystem permissions issue on the host machine.",
        ],
    },
    CauseRow {
        error_kind: "automation_action_failed",
        summary: "An automation's behaviour failed or reported that it did not complete.",
        likely_causes: &[
            "The behaviour the recipe names hit an error (a missing tool, a refused write, a failed lookup).",
            "A connection the behaviour needs (Jira, GitHub, Copilot) was unavailable at the scheduled time.",
        ],
    },
    CauseRow {
        error_kind: "automation_output_failed",
        summary: "An automation ran but could not deliver its output.",
        likely_causes: &[
            "The output location is missing or not writable.",
            "The output target (a file, the editor, a notification) was closed or refused it.",
        ],
    },
    CauseRow {
        error_kind: "automation_approval_error",
        summary: "The approval popup for an automation's write could not be shown, so nothing was written.",
        likely_causes: &[
            "VS Code was not focused or had no window to show the popup in.",
            "The window was reloading or closing when the approval was requested.",
        ],
    },
    CauseRow {
        error_kind: "automation_guard_error",
        summary: "A guard (the kill switch or the budget) could not be read, so the automation did not run.",
        likely_causes: &[
            "The sidecar was down or restarting when the guard was checked.",
            "The guard's state file is missing, locked or unreadable.",
        ],
    },
    CauseRow {
        error_kind: "automation_recipe_unreadable",
        summary: "The automation recipes file could not be read; the last good recipes stay in use.",
        likely_causes: &[
            "The recipes file was edited by hand and is no longer valid.",
            "The file is missing, locked or not readable by this user.",
        ],
    },
    CauseRow {
        error_kind: "budget_exceeded",
        summary: "A configured budget limit was reached, so the run was stopped before spending more.",
        likely_causes: &[
            "The model-request or time budget for the run is set lower than the work needs.",
            "A loop or retry repeated more often than expected and used the budget up.",
        ],
    },
    CauseRow {
        error_kind: "devagent_model_unavailable",
        summary: "The developer agent asked the model for edits and the call failed, so nothing was proposed.",
        likely_causes: &[
            "Copilot Chat is not signed in, or this extension has not been given consent to use Copilot models.",
            "The requested model is temporarily unavailable or rate-limited.",
            "The request was cancelled or timed out before the model answered.",
        ],
    },
    CauseRow {
        error_kind: "devagent_answer_unreadable",
        summary: "The model answered the developer agent, but the answer could not be used as edits, so nothing was changed.",
        likely_causes: &[
            "The model replied with prose or a malformed JSON object instead of the requested edit list.",
            "An edit named a path outside the workspace or under .git, or two edits named the same file.",
            "The model proposed more edits than the agent allows in one go.",
        ],
    },
    CauseRow {
        error_kind: "devagent_commit_rejected",
        summary: "A git hook rejected the commit the pipeline's local writer made, so the edits stay uncommitted for a retry.",
        likely_causes: &[
            "The branch name or the commit message does not match what the repository's hooks require (for example the ticket key in upper case); check jobs.git.branchPattern and jobs.git.commitMessage.",
            "A pre-commit check (lint, format or tests) failed on the edited files.",
            "git could not commit for another reason, such as no user.name or user.email configured.",
        ],
    },
    CauseRow {
        error_kind: "devagent_secret_blocked",
        summary: "The pipeline's local writer produced something that looks like a secret (or a secret-named file), so nothing was committed.",
        likely_causes: &[
            "The model copied a credential from the ticket or a context file into an edit; remove it from the working tree, rotate it if it was real, then run the ticket again.",
            "A new .env, .pem, .key or id_* file is in the checkout and git does not track it; remove it or add it to .gitignore.",
        ],
    },
    CauseRow {
        error_kind: "devagent_tests_failed",
        summary: "The repository's typecheck or test command still failed after the writer's retries, so the work is committed but not verified.",
        likely_causes: &[
            "The change breaks a test or a type the model could not fix from the command output; open the branch and run the same command.",
            "The command needs something the checkout lacks (an install step, a service, a variable); run it by hand once to see.",
            "The command timed out; it may be too slow for the pipeline's limit.",
        ],
    },
    CauseRow {
        error_kind: "devagent_validation_unmet",
        summary: "The checker still found an acceptance criterion unmet after the writer's retries, so the work is committed but not verified.",
        likely_causes: &[
            "The change does not satisfy a criterion; read the checker's reasons in the run result and compare with the files.",
            "The criterion is vague or contradicts another one, so no edit can satisfy it.",
        ],
    },
    CauseRow {
        error_kind: "devagent_push_rejected",
        summary: "A git hook or the remote rejected the push of the verified ticket branch, so nothing was published; the work stays committed locally.",
        likely_causes: &[
            "A pre-push hook in the repository refused the branch (a name rule, a lint or test step); the hook's own message was shown in the run result.",
            "The remote refused it: no permission to push, a protected branch rule, or a signed-in account without access.",
            "The remote is not reachable from this machine (network, VPN or proxy).",
        ],
    },
    CauseRow {
        error_kind: "devagent_pr_failed",
        summary: "gh could not look up or open the pull request for the pushed branch, so no pull request was opened.",
        likely_causes: &[
            "gh is not signed in to the repository's host; run gh auth login --hostname for it.",
            "The base branch or the title does not satisfy a rule on the host (for example a required title shape).",
            "The branch was pushed but the host has not indexed it yet; run it again, an existing pull request is reused.",
        ],
    },
    CauseRow {
        error_kind: "devagent_worktree_stopped",
        summary: "The run's own worktree could not be made, reused or brought up to date, so nothing was written.",
        likely_causes: &[
            "The ticket branch and its remote copy have diverged; J.O.B.S never merges, rebases or resets, so resolve it in the worktree yourself and run the ticket again.",
            "The branch is already checked out in another worktree or in your own checkout; close that one or pick another branch.",
            "Ad-hoc work promoted to a ticket did not apply on top of the fresh default branch; the files that conflict were named in the run result.",
        ],
    },
    CauseRow {
        error_kind: "devagent_install_failed",
        summary: "The repository's install command failed in the new worktree, so nothing was written.",
        likely_causes: &[
            "The package registry is not reachable from this machine (network, VPN, proxy or sign-in).",
            "The lockfile and the manifest disagree, so a frozen install refuses to go on.",
            "The install needs a tool or a version this machine lacks.",
        ],
    },
    CauseRow {
        error_kind: "devagent_docs_failed",
        summary: "Generating or committing the docs for the touched files failed, so the pull request was opened without them.",
        likely_causes: &[
            "The model was not available or the budget stopped the docs request.",
            "A commit hook rejected the docs commit.",
            "The model's answer could not be used as documentation.",
        ],
    },
    CauseRow {
        error_kind: "devagent_flow_broken",
        summary: "The run's one loop (Development <-> Self-Review) reached a step that is not part of it, or reached one with a change Self-Review had not read, so it stopped there and nothing was pushed.",
        likely_causes: &[
            "A new step or a changed order in the pipeline sends the run to a phase the loop does not list; this is a J.O.B.S defect, not a problem with the ticket or the repository.",
            "A writer round (Tests, Checks or a commit hook) changed files and the run moved on before Self-Review read them.",
        ],
    },
    CauseRow {
        error_kind: "ticket_fetch_failed",
        summary: "The ticket could not be fetched at the start of the run.",
        likely_causes: &[
            "The ticket key does not exist or is not visible to this account.",
            "The Jira connection (MCP) was unavailable or its sign-in expired.",
        ],
    },
    CauseRow {
        error_kind: "refine_failed",
        summary: "The ticket could not be refined into a usable story.",
        likely_causes: &[
            "The ticket has too little detail to refine.",
            "The model call failed or returned nothing usable.",
        ],
    },
    CauseRow {
        error_kind: "plan_failed",
        summary: "A plan could not be produced from the refined ticket.",
        likely_causes: &[
            "No repository could be matched to the ticket.",
            "The model call failed or returned a plan that did not pass its checks.",
        ],
    },
    CauseRow {
        error_kind: "pipeline_failed",
        summary: "The run stopped without a more specific stage failure.",
        likely_causes: &[
            "The run reached its failed state from an earlier stage; the steps in this report show where.",
            "An unexpected condition ended the run; treat it as a new failure shape if it repeats.",
        ],
    },
    CauseRow {
        error_kind: "recovery_gh_transient",
        summary: "A gh call failed with a transient error (a 5xx, a timeout, a dropped connection) and was repeated.",
        likely_causes: &[
            "The GitHub host (or a proxy in front of it) had a short outage or was rate-limiting.",
            "The network between this machine and the host dropped for a moment (VPN reconnect, Wi-Fi roaming).",
            "If the outcome is gave-up: the outage lasted longer than the bounded retries.",
        ],
    },
    CauseRow {
        error_kind: "recovery_git_transient",
        summary: "A git call failed with a transient error (a lock file, a dropped connection) and was repeated.",
        likely_causes: &[
            "Another git process (an editor, a background fetch) held the index lock for a moment.",
            "The remote or the network dropped the connection during fetch, pull or push.",
            "If the outcome is gave-up: the lock or the outage outlived the bounded retries.",
        ],
    },
    CauseRow {
        error_kind: "recovery_mcp_tool_retry",
        summary: "An Atlassian connector tool call failed with a transient error and was repeated.",
        likely_causes: &[
            "Jira or Confluence answered with a timeout or a 5xx for a moment.",
            "The connector was busy starting up (a cold start of the pinned uvx package).",
            "If the outcome is gave-up: the tracker stayed unavailable for longer than the bounded retries.",
        ],
    },
    CauseRow {
        error_kind: "recovery_mcp_restart",
        summary: "The Atlassian connector died or failed its handshake, and was started again.",
        likely_causes: &[
            "The connector process exited (out of memory, killed by security software, a crash in the package).",
            "The pipe to the connector closed in the middle of a call.",
            "The first handshake timed out because the package was being fetched.",
        ],
    },
    CauseRow {
        error_kind: "recovery_mcp_unavailable",
        summary: "The Atlassian connector could not be used, so the step that needed it stopped with a message.",
        likely_causes: &[
            "uvx or the pinned mcp-atlassian package is missing or blocked.",
            "The personal access token is missing, expired or rejected.",
            "The tracker is unreachable from this network.",
        ],
    },
    CauseRow {
        error_kind: "recovery_model_transient",
        summary: "A Copilot call failed with a transient error (a timeout, a rate limit, a 5xx) and was repeated.",
        likely_causes: &[
            "Copilot was rate-limiting or briefly unavailable.",
            "The Copilot CLI took longer than its time limit on a large prompt.",
            "If the outcome is gave-up: the outage outlived the bounded retries.",
        ],
    },
    CauseRow {
        error_kind: "recovery_model_fallback",
        summary: "The wanted Copilot model was not available, and another route was taken (the next model, or the CLI's own default).",
        likely_causes: &[
            "The model id is not enabled for this account or organisation.",
            "The model id is spelled differently in this Copilot version.",
            "The error wording this build matches on is a guess: the raw error text in this report is the real wording.",
        ],
    },
    CauseRow {
        error_kind: "recovery_model_dev_decision",
        summary: "The development model was not available, so J.O.B.S asked the person instead of using another model.",
        likely_causes: &[
            "The development model id is not enabled for this account or organisation.",
            "A repo or prompt pins a model that this Copilot does not offer.",
            "The raw error text in this report shows how the CLI or vscode.lm worded the refusal.",
        ],
    },
    CauseRow {
        error_kind: "recovery_summary_template",
        summary: "The summary model failed, and the deterministic template summary was used instead.",
        likely_causes: &[
            "None of the summarize models (Haiku 5.5, then Haiku 4.5) is available to this account.",
            "Copilot was unavailable or rate-limited at the time of the poll.",
            "The model answered with something that was not the expected shape.",
        ],
    },
    CauseRow {
        error_kind: "recovery_prescreen_skipped",
        summary: "The light pre-screen failed, so the run went on without it (the development request was made as before).",
        likely_causes: &[
            "The light model (Haiku 5.5, then Haiku 4.5) is not available or Copilot was unavailable.",
            "The model's answer was not in the expected shape.",
        ],
    },
    CauseRow {
        error_kind: "recovery_sidecar_restart",
        summary: "The sidecar process exited and was restarted, and the work went on.",
        likely_causes: &[
            "An unhandled panic inside jobs-core.",
            "The process was killed by the OS or by security software.",
            "A dependency the sidecar links against failed to load.",
        ],
    },
    CauseRow {
        error_kind: "recovery_sidecar_crash_loop",
        summary: "The sidecar kept exiting and was not restarted again; the person was told what to do next.",
        likely_causes: &[
            "A panic that repeats on the same input.",
            "Security software blocks the binary every time it starts.",
            "A damaged storage file the sidecar reads at start.",
        ],
    },
    CauseRow {
        error_kind: "recovery_sidecar_request_retry",
        summary: "A request to the sidecar failed because it exited, and was repeated once it was back.",
        likely_causes: &[
            "The sidecar exited while the request was in flight (see the matching sidecar_restart report).",
            "The request was a read, so repeating it is safe.",
        ],
    },
    CauseRow {
        error_kind: "recovery_storage_write_retry",
        summary: "A write to J.O.B.S storage was refused (a sharing violation, a lock) and was repeated.",
        likely_causes: &[
            "Antivirus or an indexer held the file open for a moment (Windows reports it as an access denied error).",
            "Two windows wrote the same file at once.",
            "If the outcome is gave-up: the folder is read-only, full or on a disconnected drive.",
        ],
    },
    CauseRow {
        error_kind: "recovery_inbox_poll_backoff",
        summary: "An Inbox poll failed, so the last good snapshot is shown and the next poll waits longer.",
        likely_causes: &[
            "gh or the Atlassian connector was unreachable at the time of the poll.",
            "Rate limiting by the host (see the rate-limit scenario).",
            "The VPN was down.",
        ],
    },
    CauseRow {
        error_kind: "recovery_viewer_write_retry",
        summary: "A viewer could not save its own state or cache and tried again.",
        likely_causes: &[
            "The storage folder was locked for a moment by another process.",
            "If the outcome is gave-up: the storage folder is not writable.",
        ],
    },
    CauseRow {
        error_kind: "recovery_hook_timeout",
        summary: "A repository hook or check did not finish in time, so the step stopped with a message naming the limit.",
        likely_causes: &[
            "The hook or the test command is slower than its time limit on this machine.",
            "The command is waiting for input that never comes.",
            "The limit is a tunable (see the tunables registry); raising it is the next step.",
        ],
    },
    CauseRow {
        error_kind: "recovery_jira_transient",
        summary: "A Jira call failed with a transient error (a 5xx, a timeout, a dropped connection) and was repeated.",
        likely_causes: &[
            "Jira (or a proxy in front of it) had a short outage.",
            "The network between this machine and Jira dropped for a moment (VPN reconnect, Wi-Fi roaming).",
            "If the outcome is gave-up: the outage outlived the bounded retries.",
        ],
    },
    CauseRow {
        error_kind: "recovery_jira_rate_limit",
        summary: "Jira rate-limited J.O.B.S, so the calls backed off and the last good data is shown.",
        likely_causes: &[
            "Too many calls in a short time (several windows, a short poll interval or a big repo list).",
            "A secondary or abuse limit on the account or the shared address behind the proxy.",
            "The wait the host asked for is in the raw error text when it gave one.",
        ],
    },
    CauseRow {
        error_kind: "recovery_jira_html",
        summary: "Jira answered with a web page where JSON was expected.",
        likely_causes: &[
            "A proxy, a VPN portal or a single-sign-on page is in the way: it needs a sign-in in a browser.",
            "The address is wrong (a missing context path such as /jira, or the web address instead of the API address).",
            "The proxy settings (http.proxy, HTTPS_PROXY) differ between VS Code and this process.",
        ],
    },
    CauseRow {
        error_kind: "recovery_jira_access",
        summary: "Jira refused the credential, or the account may not do this.",
        likely_causes: &[
            "The token expired, was revoked, or personal access tokens are turned off for this account.",
            "A 403: the account lacks the permission, or the organisation needs its single sign-on authorised for the token.",
            "Jira only: repeated bad logins lock the account until a CAPTCHA is answered in a browser.",
        ],
    },
    CauseRow {
        error_kind: "recovery_confluence_transient",
        summary: "A Confluence call failed with a transient error (a 5xx, a timeout, a dropped connection) and was repeated.",
        likely_causes: &[
            "Confluence (or a proxy in front of it) had a short outage or was restarting.",
            "The network between this machine and Confluence dropped for a moment (VPN reconnect, Wi-Fi roaming).",
            "If the outcome is gave-up: the outage outlived the bounded retries.",
        ],
    },
    CauseRow {
        error_kind: "recovery_confluence_rate_limit",
        summary: "Confluence rate-limited J.O.B.S, so the calls backed off.",
        likely_causes: &[
            "Too many page reads in a short time (a wide search or a deep child listing).",
            "A limit on the account or the shared address behind the proxy.",
            "The wait the host asked for is in the raw error text when it gave one.",
        ],
    },
    CauseRow {
        error_kind: "recovery_confluence_html",
        summary: "Confluence answered with a web page where JSON was expected.",
        likely_causes: &[
            "A proxy, a VPN portal or a single-sign-on page is in the way: it needs a sign-in in a browser.",
            "The address is wrong (a missing context path such as /confluence, or the web address instead of the API address).",
            "The proxy settings (http.proxy, HTTPS_PROXY) differ between VS Code and this process.",
        ],
    },
    CauseRow {
        error_kind: "recovery_confluence_access",
        summary: "Confluence refused the credential, or the account may not do this.",
        likely_causes: &[
            "The token expired, was revoked, or personal access tokens are turned off for this account.",
            "A Jira token was stored where a Confluence one is needed: the two are separate (Set Confluence token).",
            "A 403: the account cannot see that space or page, or may not write there.",
        ],
    },
    CauseRow {
        error_kind: "recovery_github_transient",
        summary: "A GitHub call failed with a transient error (a 5xx, a timeout, a dropped connection) and was repeated.",
        likely_causes: &[
            "GitHub (or a proxy in front of it) had a short outage.",
            "The network between this machine and GitHub dropped for a moment (VPN reconnect, Wi-Fi roaming).",
            "If the outcome is gave-up: the outage outlived the bounded retries.",
        ],
    },
    CauseRow {
        error_kind: "recovery_github_rate_limit",
        summary: "GitHub rate-limited J.O.B.S, so the calls backed off and the last good data is shown.",
        likely_causes: &[
            "Too many calls in a short time (several windows, a short poll interval or a big repo list).",
            "A secondary or abuse limit on the account or the shared address behind the proxy.",
            "The wait the host asked for is in the raw error text when it gave one.",
        ],
    },
    CauseRow {
        error_kind: "recovery_github_html",
        summary: "GitHub answered with a web page where JSON was expected.",
        likely_causes: &[
            "A proxy, a VPN portal or a single-sign-on page is in the way: it needs a sign-in in a browser.",
            "The address is wrong (a missing context path such as /jira, or the web address instead of the API address).",
            "The proxy settings (http.proxy, HTTPS_PROXY) differ between VS Code and this process.",
        ],
    },
    CauseRow {
        error_kind: "recovery_github_access",
        summary: "GitHub refused the credential, or the account may not do this.",
        likely_causes: &[
            "The token expired, was revoked, or personal access tokens are turned off for this account.",
            "A 403: the account lacks the permission, or the organisation needs its single sign-on authorised for the token.",
            "Jira only: repeated bad logins lock the account until a CAPTCHA is answered in a browser.",
        ],
    },
    CauseRow {
        error_kind: "recovery_credential_fallback",
        summary: "The first credential source had nothing or was refused, so the next source in the chain was used.",
        likely_causes: &[
            "The stored token was removed, expired or revoked, and the gh CLI's own sign-in answered instead.",
            "The environment variable for the token is not set in this process.",
            "A fallback to gh means J.O.B.S is using a token it does not own: store its own token to stop this.",
        ],
    },
    CauseRow {
        error_kind: "viewer_review_post_failed",
        summary: "An approved PR review from the PRs Viewer or the review chat was not confirmed as posted to GitHub.",
        likely_causes: &[
            "`gh pr review` failed (signed out, no access to the repository, the pull request closed or merged); the poster's message says which.",
            "The review engine did not post it: the mode lock (PO mode), the kill switch, or no approval recorded for the decision.",
            "Another poster (a second window or the ledger watcher) still held the draft when the wait ran out: check the pull request before retrying, it may already be posted.",
        ],
    },
    CauseRow {
        error_kind: "viewer_recheck_post_failed",
        summary: "An approved Re-check from the PRs Viewer was not confirmed as posted to GitHub.",
        likely_causes: &[
            "`gh pr review` failed (signed out, no access to the repository, the pull request closed or merged); the poster's message says which.",
            "The review engine did not post it: the mode lock (PO mode), the kill switch, or no approval recorded for the decision.",
            "Another poster (a second window or the ledger watcher) still held the draft when the wait ran out: check the pull request before retrying, it may already be posted.",
        ],
    },
    CauseRow {
        error_kind: UNKNOWN_KIND,
        summary: "The error kind was not recognised by this crate's deterministic cause table.",
        likely_causes: &[
            "No mapped cause exists yet for this error kind — treat it as a new failure shape.",
        ],
    },
];

/// Every `error_kind` resolves to a cause — an unrecognised one falls back
/// to the `"unknown"` row rather than this function returning `Option`, so
/// the Suspected Cause section is never simply missing from a report.
pub fn suspected_cause(error_kind: &str) -> SuspectedCause {
    let row = CAUSE_TABLE
        .iter()
        .find(|row| row.error_kind == error_kind)
        .or_else(|| {
            CAUSE_TABLE
                .iter()
                .find(|row| row.error_kind == UNKNOWN_KIND)
        })
        .expect("CAUSE_TABLE always carries an 'unknown' fallback row");

    SuspectedCause {
        summary: row.summary.to_string(),
        likely_causes: row.likely_causes.iter().map(|s| s.to_string()).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_known_error_kind_resolves_to_its_own_row() {
        let cause = suspected_cause("git_verify_mismatch");
        assert!(cause.summary.contains("git independently"));
        assert!(!cause.likely_causes.is_empty());
    }

    #[test]
    fn a_failed_viewer_post_has_its_own_cause() {
        for kind in ["viewer_review_post_failed", "viewer_recheck_post_failed"] {
            let cause = suspected_cause(kind);
            assert!(!cause.summary.contains("not recognised"), "{kind}");
            assert!(cause
                .likely_causes
                .iter()
                .any(|c| c.contains("gh pr review")));
        }
    }

    #[test]
    fn an_unrecognised_error_kind_falls_back_to_unknown_rather_than_being_empty() {
        let cause = suspected_cause("something_nobody_has_seen_before");
        assert!(cause.summary.contains("not recognised"));
        assert!(!cause.likely_causes.is_empty());
    }

    #[test]
    fn every_row_has_at_least_one_likely_cause() {
        for row in CAUSE_TABLE {
            assert!(
                !row.likely_causes.is_empty(),
                "row '{}' has no likely causes",
                row.error_kind
            );
        }
    }

    #[test]
    fn error_kinds_are_unique() {
        let mut seen = std::collections::HashSet::new();
        for row in CAUSE_TABLE {
            assert!(
                seen.insert(row.error_kind),
                "duplicate error_kind '{}'",
                row.error_kind
            );
        }
    }

    #[test]
    fn each_of_the_jira_confluence_github_credential_recovery_kinds_has_its_own_row() {
        let unknown = suspected_cause("__never__").summary;
        for kind in [
            "recovery_jira_transient",
            "recovery_jira_rate_limit",
            "recovery_jira_html",
            "recovery_jira_access",
            "recovery_confluence_transient",
            "recovery_confluence_rate_limit",
            "recovery_confluence_html",
            "recovery_confluence_access",
            "recovery_github_transient",
            "recovery_github_rate_limit",
            "recovery_github_html",
            "recovery_github_access",
            "recovery_credential_fallback",
        ] {
            assert_eq!(
                CAUSE_TABLE.iter().filter(|r| r.error_kind == kind).count(),
                1,
                "{kind}"
            );
            let cause = suspected_cause(kind);
            assert_ne!(cause.summary, unknown, "{kind} fell to the unknown row");
            assert!(!cause.likely_causes.is_empty(), "{kind}");
        }
    }

    #[test]
    fn every_recovery_row_is_unique_in_its_summary() {
        let mut seen = std::collections::HashSet::new();
        for row in CAUSE_TABLE
            .iter()
            .filter(|r| r.error_kind.starts_with("recovery_"))
        {
            assert!(
                seen.insert(row.summary),
                "duplicate summary for '{}'",
                row.error_kind
            );
        }
    }
}
