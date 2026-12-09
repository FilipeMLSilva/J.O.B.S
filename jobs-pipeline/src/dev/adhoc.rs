//! Ad-hoc work promoted into the ticket pipeline (the design notes milestone
//! C11). You start untracked work, decide it deserves a ticket and say "create
//! a branch"; J.O.B.S takes over from that point. The pipeline therefore
//! enters mid-flight: the branch and its diff already exist, so the fetch,
//! refine, assign and poll stages are already satisfied and are recorded as
//! skipped. What is left runs as usual: plan (taken from the diff) -> verify
//! against git (commits, secret scan) -> open the PR.
//!
//! Three rules shape this module:
//! - **Dev mode never writes to Jira.** Whether the work belongs to an
//!   existing ticket, a ticket the human creates, or the placeholder
//!   `TASK-0000` is asked through an A7 Decision ([`build_promotion_decision`]);
//!   nothing here has a Jira port at all, and `Gate::check(Dev, CreateStory)`
//!   is refused (asserted in the tests below).
//! - **`TASK-0000` is unfinished by definition.** A PR under it is flagged,
//!   and [`merge_blocker`] says so. Merging is refused in every mode anyway
//!   (`Gate::check(_, PrMerge)`); this only makes the reason specific.
//! - **Re-key is a plan, not an action.** [`plan_rekey`] computes the new
//!   branch name and PR title from the old ones. The extension runs the `git`
//!   and `gh` commands; this crate stays free of the network and of
//!   subprocesses, like the rest of `dev`.

use std::fmt;

use super::coding_agent::CodingAgent;
use super::decision::{Decision, DecisionAction, DecisionKind, DecisionOption};
use super::git_inspector::GitInspector;
use super::pipeline::{DevPipeline, PipelineOutcome, PipelineRun};
use super::plan::{Milestone, Plan};
use super::stage::{DevStage, StepRecord};
use super::ticket::TicketSource;
use crate::cancel::CancelToken;
use crate::model_client::ModelClient;
use jobs_guard::{Gate, Mode, Tool};

/// The placeholder key for ad-hoc work that has no ticket yet.
pub const PLACEHOLDER_KEY: &str = "TASK-0000";

pub fn is_placeholder_key(key: &str) -> bool {
    key.eq_ignore_ascii_case(PLACEHOLDER_KEY)
}

/// `ABC-123` shape: an upper-case letter, then letters/digits/underscores,
/// a dash and digits. The placeholder matches this shape too.
pub fn is_valid_key(key: &str) -> bool {
    let Some((project, number)) = key.rsplit_once('-') else {
        return false;
    };
    let mut chars = project.chars();
    let first_ok = chars.next().is_some_and(|c| c.is_ascii_uppercase());
    first_ok
        && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        && !number.is_empty()
        && number.chars().all(|c| c.is_ascii_digit())
}

/// A valid key that is not the placeholder.
pub fn is_real_key(key: &str) -> bool {
    is_valid_key(key) && !is_placeholder_key(key)
}

/// Lower-case words of `title` joined by `-`, at most 40 characters, never
/// empty (`work` when the title has no usable characters).
pub fn slugify(title: &str) -> String {
    let mut slug = String::new();
    let mut pending_dash = false;
    for c in title.chars() {
        if c.is_ascii_alphanumeric() {
            if pending_dash && !slug.is_empty() {
                slug.push('-');
            }
            pending_dash = false;
            slug.push(c.to_ascii_lowercase());
        } else {
            pending_dash = true;
        }
    }
    slug.truncate(40);
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        "work".to_string()
    } else {
        slug
    }
}

/// What `jobs.git.branchPattern` is when unset: the shape the work repos' hooks require (J4), the key in upper case.
pub const DEFAULT_BRANCH_PATTERN: &str = "feature/{TICKET}-{slug}";

/// The most characters of the `{slug}` in a branch name. `feature/ABC-1234-` plus this stays under 128, the longest name some CI
/// systems accept when the branch becomes an image tag.
pub const MAX_BRANCH_SLUG_CHARS: usize = 100;

pub fn slug_words(title: &str) -> String {
    let full = slugify_unbounded(title);
    if full.len() <= MAX_BRANCH_SLUG_CHARS {
        return full;
    }
    let cut = &full[..MAX_BRANCH_SLUG_CHARS];
    match cut.rfind('-') {
        Some(at) if at > 0 => cut[..at].to_string(),
        _ => cut.to_string(),
    }
}

/// [`slugify`] without its 40-character cut.
fn slugify_unbounded(title: &str) -> String {
    let mut slug = String::new();
    let mut pending_dash = false;
    for c in title.chars() {
        if c.is_ascii_alphanumeric() {
            if pending_dash && !slug.is_empty() {
                slug.push('-');
            }
            pending_dash = false;
            slug.push(c.to_ascii_lowercase());
        } else {
            pending_dash = true;
        }
    }
    if slug.is_empty() {
        "work".to_string()
    } else {
        slug
    }
}

/// Why `pattern` cannot be a branch pattern, or `None`. It must name the ticket (`{ticket}` or `{TICKET}`), and
/// what is left once the placeholders are filled must be a plain branch name: letters, digits, `. _ - /` only,
/// no spaces, no `..`, not starting with `-` or `/`, not ending with `.`, no component starting with `.` or ending with `.lock`.
pub fn branch_pattern_problem(pattern: &str) -> Option<String> {
    if !pattern.contains("{ticket}") && !pattern.contains("{TICKET}") {
        return Some(
            "a branch pattern must contain {TICKET} (or {ticket}) so the branch names its ticket"
                .into(),
        );
    }
    let filled = pattern
        .replace("{TICKET}", "ABC-1")
        .replace("{ticket}", "abc-1")
        .replace("{slug}", "a-slug");
    let plain = !filled.is_empty()
        && !filled.starts_with(['-', '/'])
        && !filled.ends_with('/')
        && !filled.contains("..")
        && !filled.contains("//")
        && !filled.ends_with('.')
        // git refuses a component that starts with `.` or ends with `.lock` (regression: names.rs).
        && filled
            .split('/')
            .all(|part| !part.starts_with('.') && !part.ends_with(".lock"))
        && filled
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'));
    (!plain).then(|| {
        format!("'{pattern}' is not a plain branch name once filled in (letters, digits and . _ - / only; {{TICKET}}, {{ticket}} and {{slug}} are the placeholders)")
    })
}

/// `pattern` with `{TICKET}` (the key as given, upper case), `{ticket}` (lower case) and `{slug}` (the whole title,
/// see [`slug_words`]) filled in. An empty pattern is the default.
pub fn render_branch(pattern: &str, key: &str, title: &str) -> String {
    let pattern = if pattern.trim().is_empty() {
        DEFAULT_BRANCH_PATTERN
    } else {
        pattern.trim()
    };
    pattern
        .replace("{TICKET}", &key.to_uppercase())
        .replace("{ticket}", &key.to_lowercase())
        .replace("{slug}", &slug_words(title))
}

/// `feature/<KEY>-<slug>` by default, for example `feature/TASK-0000-add-a-limiter`.
pub fn branch_name(key: &str, title: &str) -> String {
    render_branch(DEFAULT_BRANCH_PATTERN, key, title)
}

/// `[KEY] - title`, the PR title convention (the same as `jobs.git.prTitle`'s default, `[{TICKET}] - {title}`).
pub fn pr_title(key: &str, title: &str) -> String {
    format!("[{key}] - {}", title.trim())
}

/// Why a PR under this key must not be merged, or `None` for a real key
/// (which is still never merged by J.O.B.S; see `Gate::check`).
pub fn merge_blocker(key: &str) -> Option<String> {
    is_placeholder_key(key).then(|| {
        format!("this work is still under the placeholder {PLACEHOLDER_KEY}; re-key it to a real ticket before it goes anywhere near a merge")
    })
}

// ------------------------------------------------------------- pull requests

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestError(pub String);

impl fmt::Display for PullRequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "pull request error: {}", self.0)
    }
}

impl std::error::Error for PullRequestError {}

/// What to open. `base` is the branch the PR targets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrRequest {
    pub repo: String,
    pub branch: String,
    pub base: String,
    pub title: String,
    pub body: String,
}

/// The forge seam for ad-hoc runs. Production is `gh`, relayed through the
/// shell. `existing` is how "the PR is already open" counts as a satisfied
/// stage.
pub trait PullRequests {
    fn existing(&self, repo: &str, branch: &str) -> Result<Option<String>, PullRequestError>;
    fn open(&self, request: &PrRequest) -> Result<String, PullRequestError>;
}

// ----------------------------------------------------------------- the run

/// What an ad-hoc run starts from. No ticket is fetched: `title` is what the
/// human called the work.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdHocInput {
    /// A real key, or [`PLACEHOLDER_KEY`].
    pub key: String,
    pub repo: String,
    pub branch: String,
    pub base: String,
    pub title: String,
}

fn stopped(key: &str, mut steps: Vec<StepRecord>, stage: DevStage) -> PipelineRun {
    steps.push(StepRecord::new(stage, "stopped by user"));
    PipelineRun {
        ticket_id: key.to_string(),
        steps,
        outcome: PipelineOutcome::Stopped { stage },
    }
}

fn failed(key: &str, steps: Vec<StepRecord>, stage: DevStage, reason: String) -> PipelineRun {
    PipelineRun {
        ticket_id: key.to_string(),
        steps,
        outcome: PipelineOutcome::Failed { stage, reason },
    }
}

fn adhoc_pr_body(input: &AdHocInput) -> String {
    let mut body = format!(
        "Ad-hoc work promoted into the ticket pipeline by J.O.B.S.\n\nTicket: {}\n",
        input.key
    );
    if let Some(blocker) = merge_blocker(&input.key) {
        body.push_str(&format!("\nUNFINISHED: {blocker}.\n"));
    }
    body.push_str("\nChecked against git by J.O.B.S. It is not merged.");
    body
}

impl<T, M, C, G> DevPipeline<T, M, C, G>
where
    T: TicketSource,
    M: ModelClient,
    C: CodingAgent,
    G: GitInspector,
{
    /// Enter the pipeline mid-flight, from a branch that already holds the
    /// work. Fetch, refine, assign and poll are satisfied by the branch and
    /// are recorded as skipped (the ticket source, the model and the coding
    /// agent are never called). Plan comes from the diff, verify is the usual
    /// git check (branch, commits, secret scan), then the PR is opened
    /// unless one is already open for the branch.
    ///
    /// `Verified.pr_url` is the PR's URL (opened now or found); every other
    /// outcome means no PR was opened by this call.
    pub fn run_from_branch(
        &self,
        input: &AdHocInput,
        prs: &dyn PullRequests,
        cancel: &CancelToken,
    ) -> PipelineRun {
        let key = input.key.as_str();
        let mut steps = Vec::new();

        if cancel.is_cancelled() {
            return stopped(key, steps, DevStage::Fetch);
        }
        if !is_valid_key(key) {
            steps.push(StepRecord::new(
                DevStage::Fetch,
                format!("'{key}' is not a ticket key like ABC-123 or {PLACEHOLDER_KEY}"),
            ));
            return failed(
                key,
                steps,
                DevStage::Fetch,
                format!("'{key}' is not a ticket key"),
            );
        }
        steps.push(StepRecord::new(
            DevStage::Fetch,
            format!(
                "ad-hoc: skipped fetch, the work already exists on branch {} (key {key})",
                input.branch
            ),
        ));
        steps.push(StepRecord::new(
            DevStage::Refine,
            "ad-hoc: skipped refine, there is nothing to refine",
        ));

        if cancel.is_cancelled() {
            return stopped(key, steps, DevStage::Plan);
        }
        let planned_files = match self.git_inspector.diff_files(&input.repo, &input.branch) {
            Ok(files) => files,
            Err(err) => {
                steps.push(StepRecord::new(
                    DevStage::Plan,
                    format!("git inspection failed: {}", err.0),
                ));
                return failed(key, steps, DevStage::Plan, err.0);
            }
        };
        let plan = Plan {
            milestones: vec![
                Milestone {
                    name: "Verify".to_string(),
                    breakpoint: "the branch has real commits and a clean diff".to_string(),
                },
                Milestone {
                    name: "PR".to_string(),
                    breakpoint: format!(
                        "a PR titled '{}' is open against {}",
                        pr_title(key, &input.title),
                        input.base
                    ),
                },
            ],
            planned_files,
        };
        steps.push(StepRecord::new(
            DevStage::Plan,
            format!(
                "{} milestones, {} planned file(s) taken from the branch diff",
                plan.milestones.len(),
                plan.planned_files.len()
            ),
        ));
        steps.push(StepRecord::new(
            DevStage::Assign,
            "ad-hoc: skipped coding agent, the work is already done on the branch",
        ));
        steps.push(StepRecord::new(
            DevStage::Poll,
            "ad-hoc: skipped poll, there is no agent to wait for",
        ));

        if cancel.is_cancelled() {
            return stopped(key, steps, DevStage::Verify);
        }
        // Ad-hoc work is often still uncommitted; say so plainly instead of
        // the coding-agent wording `verify` uses for the same condition.
        if let (Ok(true), Ok(commits)) = (
            self.git_inspector.branch_exists(&input.repo, &input.branch),
            self.git_inspector.commits(&input.repo, &input.branch),
        ) {
            if commits.is_empty() {
                let reason = format!(
                    "branch {} has no commits ahead of {}; commit your work, then promote it again",
                    input.branch, input.base
                );
                steps.push(StepRecord::new(DevStage::Verify, reason.clone()));
                return failed(key, steps, DevStage::Verify, reason);
            }
        }
        let outcome = self.verify(
            &input.repo,
            &input.branch,
            "",
            &plan.planned_files,
            &mut steps,
        );
        let PipelineOutcome::Verified {
            branch,
            commits,
            files_touched,
            ..
        } = outcome
        else {
            return PipelineRun {
                ticket_id: key.to_string(),
                steps,
                outcome,
            };
        };

        if cancel.is_cancelled() {
            return stopped(key, steps, DevStage::Done);
        }
        let pr_url = match prs.existing(&input.repo, &input.branch) {
            Ok(Some(url)) => {
                steps.push(StepRecord::new(
                    DevStage::Done,
                    format!("ad-hoc: skipped PR open, {url} is already open for this branch"),
                ));
                url
            }
            Ok(None) => {
                if let Err(refusal) = Gate::check(Mode::Dev, Tool::PrOpen) {
                    steps.push(StepRecord::new(
                        DevStage::Done,
                        format!("gate refused: {refusal}"),
                    ));
                    return failed(key, steps, DevStage::Verify, refusal.to_string());
                }
                let request = PrRequest {
                    repo: input.repo.clone(),
                    branch: input.branch.clone(),
                    base: input.base.clone(),
                    title: pr_title(key, &input.title),
                    body: adhoc_pr_body(input),
                };
                match prs.open(&request) {
                    Ok(url) => {
                        steps.push(StepRecord::new(
                            DevStage::Done,
                            format!("opened PR {url} titled '{}'", request.title),
                        ));
                        url
                    }
                    Err(PullRequestError(reason)) => {
                        steps.push(StepRecord::new(
                            DevStage::Done,
                            format!("could not open the PR: {reason}"),
                        ));
                        return failed(
                            key,
                            steps,
                            DevStage::Verify,
                            format!("could not open the PR: {reason}"),
                        );
                    }
                }
            }
            Err(PullRequestError(reason)) => {
                steps.push(StepRecord::new(
                    DevStage::Done,
                    format!("could not look for an existing PR: {reason}"),
                ));
                return failed(key, steps, DevStage::Verify, reason);
            }
        };
        if let Some(blocker) = merge_blocker(key) {
            steps.push(StepRecord::new(
                DevStage::Done,
                format!("flagged unfinished: {blocker}"),
            ));
        }
        PipelineRun {
            ticket_id: key.to_string(),
            steps,
            outcome: PipelineOutcome::Verified {
                pr_url,
                branch,
                commits,
                files_touched,
            },
        }
    }
}

// ------------------------------------------------------------------- re-key

/// What re-keying a `TASK-0000` run to a real key changes. The extension runs
/// the commands; the ledger gets one entry per re-key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RekeyPlan {
    pub old_key: String,
    pub new_key: String,
    pub old_branch: String,
    pub new_branch: String,
    pub new_pr_title: String,
}

fn find_ignore_ascii_case(haystack: &str, needle: &str) -> Option<usize> {
    let (h, n) = (haystack.to_ascii_lowercase(), needle.to_ascii_lowercase());
    h.find(&n)
}

/// Plan the re-key. Only a placeholder run can be re-keyed, and only to a
/// real key. `current_pr_title` is the open PR's title when there is one
/// (`[TASK-0000] ...` becomes `[KEY] ...`; any other title is replaced by the
/// convention built from `title`).
pub fn plan_rekey(
    old_key: &str,
    new_key: &str,
    old_branch: &str,
    title: &str,
    current_pr_title: Option<&str>,
) -> Result<RekeyPlan, String> {
    plan_rekey_with_pattern(
        DEFAULT_BRANCH_PATTERN,
        old_key,
        new_key,
        old_branch,
        title,
        current_pr_title,
    )
}

/// [`plan_rekey`] under `jobs.git.branchPattern`. The old key is replaced where it stands in the old branch
/// (upper case stays upper case, lower stays lower), so a hand-named branch keeps its own words; a branch that
/// never carried the key is named from `pattern`.
pub fn plan_rekey_with_pattern(
    pattern: &str,
    old_key: &str,
    new_key: &str,
    old_branch: &str,
    title: &str,
    current_pr_title: Option<&str>,
) -> Result<RekeyPlan, String> {
    if !is_placeholder_key(old_key) {
        return Err(format!(
            "only a {PLACEHOLDER_KEY} run can be re-keyed, not '{old_key}'"
        ));
    }
    if !is_real_key(new_key) {
        return Err(format!("'{new_key}' is not a real ticket key like ABC-123"));
    }
    if let Some(problem) = branch_pattern_problem(if pattern.trim().is_empty() {
        DEFAULT_BRANCH_PATTERN
    } else {
        pattern.trim()
    }) {
        return Err(problem);
    }
    let new_branch = match find_ignore_ascii_case(old_branch, old_key) {
        Some(at) => {
            let found = &old_branch[at..at + old_key.len()];
            let replacement = if found.chars().any(|c| c.is_ascii_lowercase()) {
                new_key.to_lowercase()
            } else {
                new_key.to_uppercase()
            };
            format!(
                "{}{replacement}{}",
                &old_branch[..at],
                &old_branch[at + old_key.len()..]
            )
        }
        None => render_branch(pattern, new_key, title),
    };
    let old_tag = format!("[{old_key}]");
    let new_pr_title = match current_pr_title {
        Some(current) if current.starts_with(&old_tag) => {
            format!("[{new_key}]{}", &current[old_tag.len()..])
        }
        _ => pr_title(new_key, title),
    };
    Ok(RekeyPlan {
        old_key: old_key.to_string(),
        new_key: new_key.to_string(),
        old_branch: old_branch.to_string(),
        new_branch,
        new_pr_title,
    })
}

// -------------------------------------------------------- the A7 decision

pub fn build_promotion_decision(branch: &str, title: &str) -> Decision {
    Decision::build(
        format!("{PLACEHOLDER_KEY}:adhoc-promotion:{branch}"),
        PLACEHOLDER_KEY.to_string(),
        DecisionKind::AdHocPromotion,
        format!("Which ticket does '{}' belong to?", title.trim()),
        format!(
            "ad-hoc work on branch {branch} is being promoted into the ticket pipeline; \
             a new ticket is created through the PO hand-off (switched for that one write)"
        ),
        [
            DecisionOption::new(
                "Suggestion of existing ticket",
                0.45,
                true,
                DecisionAction::SuggestExistingTicket,
            ),
            DecisionOption::new(
                "Link to Jira ticket",
                0.35,
                false,
                DecisionAction::LinkExistingTicket,
            ),
            DecisionOption::new(
                "Create new one",
                0.20,
                false,
                DecisionAction::CreateTicketInJira,
            ),
        ],
    )
    .expect("the promotion decision is not a SensitiveTicket decision")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dev::coding_agent::{AgentHandle, AgentStatus, CodingAgentError};
    use crate::dev::git_inspector::GitInspectorError;
    use crate::dev::ticket::{Ticket, TicketSourceError};
    use crate::model_client::ModelClientError;
    use std::cell::RefCell;

    struct NoTickets;
    impl TicketSource for NoTickets {
        fn fetch(&self, id: &str) -> Result<Ticket, TicketSourceError> {
            panic!("an ad-hoc run must not fetch a ticket ({id})");
        }
    }
    struct NoModel;
    impl ModelClient for NoModel {
        fn complete(&self, _p: &str) -> Result<String, ModelClientError> {
            panic!("an ad-hoc run must not call the model");
        }
    }
    struct NoAgent;
    impl CodingAgent for NoAgent {
        fn assign(&self, _t: &Ticket, _p: &Plan) -> Result<AgentHandle, CodingAgentError> {
            panic!("an ad-hoc run must not assign the coding agent");
        }
        fn poll(&self, _h: &AgentHandle) -> Result<AgentStatus, CodingAgentError> {
            panic!("an ad-hoc run must not poll the coding agent");
        }
    }

    struct Git {
        commits: Vec<String>,
        files: Vec<String>,
        diff: String,
        exists: bool,
    }
    impl GitInspector for Git {
        fn branch_exists(&self, _r: &str, _b: &str) -> Result<bool, GitInspectorError> {
            Ok(self.exists)
        }
        fn commits(&self, _r: &str, _b: &str) -> Result<Vec<String>, GitInspectorError> {
            Ok(self.commits.clone())
        }
        fn diff_files(&self, _r: &str, _b: &str) -> Result<Vec<String>, GitInspectorError> {
            Ok(self.files.clone())
        }
        fn diff_content(&self, _r: &str, _b: &str) -> Result<String, GitInspectorError> {
            Ok(self.diff.clone())
        }
    }

    fn git() -> Git {
        Git {
            commits: vec!["a1b2c3d add limiter".into()],
            files: vec!["src/limit.rs".into()],
            diff: "+fn limit() {}\n".into(),
            exists: true,
        }
    }

    #[derive(Default)]
    struct Forge {
        existing: Option<String>,
        opened: RefCell<Vec<PrRequest>>,
    }
    impl PullRequests for Forge {
        fn existing(&self, _r: &str, _b: &str) -> Result<Option<String>, PullRequestError> {
            Ok(self.existing.clone())
        }
        fn open(&self, request: &PrRequest) -> Result<String, PullRequestError> {
            self.opened.borrow_mut().push(request.clone());
            Ok("https://example.invalid/pr/9".to_string())
        }
    }

    fn input(key: &str) -> AdHocInput {
        AdHocInput {
            key: key.to_string(),
            repo: "o/r".to_string(),
            branch: branch_name(key, "Add limiter"),
            base: "main".to_string(),
            title: "Add limiter".to_string(),
        }
    }

    fn pipeline(git: Git) -> DevPipeline<NoTickets, NoModel, NoAgent, Git> {
        DevPipeline::new(NoTickets, NoModel, NoAgent, git)
    }

    #[test]
    fn a_placeholder_run_skips_fetch_refine_assign_poll_and_opens_a_flagged_pr() {
        let forge = Forge::default();
        let run =
            pipeline(git()).run_from_branch(&input(PLACEHOLDER_KEY), &forge, &CancelToken::new());
        assert!(run.outcome.is_verified(), "{:?}", run.outcome);
        let details: Vec<&str> = run.steps.iter().map(|s| s.detail.as_str()).collect();
        for needle in [
            "skipped fetch",
            "skipped refine",
            "1 planned file(s) taken from the branch diff",
            "skipped coding agent",
            "skipped poll",
            "verified against git",
            "opened PR https://example.invalid/pr/9 titled '[TASK-0000] - Add limiter'",
            "flagged unfinished",
        ] {
            assert!(
                details.iter().any(|d| d.contains(needle)),
                "no step contains {needle:?}: {details:#?}"
            );
        }
        assert!(run.steps.iter().all(|s| s.mode == "dev"));
        let opened = forge.opened.borrow();
        assert_eq!(opened.len(), 1);
        assert_eq!(opened[0].title, "[TASK-0000] - Add limiter");
        assert_eq!(opened[0].branch, "feature/TASK-0000-add-limiter");
        assert!(opened[0].body.contains("UNFINISHED"));
    }

    #[test]
    fn a_real_key_run_carries_the_key_and_is_not_flagged() {
        let forge = Forge::default();
        let run = pipeline(git()).run_from_branch(&input("ABC-7"), &forge, &CancelToken::new());
        assert!(run.outcome.is_verified());
        assert_eq!(forge.opened.borrow()[0].title, "[ABC-7] - Add limiter");
        assert!(!forge.opened.borrow()[0].body.contains("UNFINISHED"));
        assert!(run.steps.iter().all(|s| !s.detail.contains("unfinished")));
    }

    #[test]
    fn an_open_pr_satisfies_the_pr_stage() {
        let forge = Forge {
            existing: Some("https://example.invalid/pr/3".to_string()),
            ..Forge::default()
        };
        let run = pipeline(git()).run_from_branch(&input("ABC-7"), &forge, &CancelToken::new());
        match run.outcome {
            PipelineOutcome::Verified { pr_url, .. } => {
                assert_eq!(pr_url, "https://example.invalid/pr/3")
            }
            other => panic!("{other:?}"),
        }
        assert!(forge.opened.borrow().is_empty());
    }

    #[test]
    fn a_branch_with_no_commits_fails_and_opens_nothing() {
        let forge = Forge::default();
        let mut g = git();
        g.commits.clear();
        let run = pipeline(g).run_from_branch(&input("ABC-7"), &forge, &CancelToken::new());
        match &run.outcome {
            PipelineOutcome::Failed { reason, .. } => assert!(reason.contains("commit your work")),
            other => panic!("{other:?}"),
        }
        assert!(forge.opened.borrow().is_empty());
    }

    #[test]
    fn a_missing_branch_fails_and_opens_nothing() {
        let forge = Forge::default();
        let mut g = git();
        g.exists = false;
        let run = pipeline(g).run_from_branch(&input("ABC-7"), &forge, &CancelToken::new());
        assert!(run.outcome.is_failed());
        assert!(forge.opened.borrow().is_empty());
    }

    #[test]
    fn a_secret_in_the_diff_blocks_the_pr() {
        let forge = Forge::default();
        let mut g = git();
        g.diff = format!("+let t = \"ghp_{}\";\n", "A".repeat(36));
        let run = pipeline(g).run_from_branch(&input("ABC-7"), &forge, &CancelToken::new());
        assert!(run.outcome.is_secret_blocked());
        assert!(forge.opened.borrow().is_empty());
    }

    #[test]
    fn a_cancelled_run_stops_before_anything_happens() {
        let forge = Forge::default();
        let cancel = CancelToken::new();
        cancel.cancel();
        let run = pipeline(git()).run_from_branch(&input("ABC-7"), &forge, &cancel);
        assert!(run.outcome.is_stopped());
        assert!(forge.opened.borrow().is_empty());
    }

    #[test]
    fn a_malformed_key_fails_at_the_first_stage() {
        let forge = Forge::default();
        let run = pipeline(git()).run_from_branch(&input("not a key"), &forge, &CancelToken::new());
        assert!(run.outcome.is_failed());
        assert!(forge.opened.borrow().is_empty());
    }

    #[test]
    fn dev_mode_can_neither_create_a_story_nor_merge() {
        assert!(Gate::check(Mode::Dev, Tool::CreateStory).is_err());
        assert!(Gate::check(Mode::Dev, Tool::PrMerge).is_err());
        assert!(Gate::check(Mode::Dev, Tool::PrOpen).is_ok());
    }

    #[test]
    fn only_the_placeholder_has_a_merge_blocker() {
        assert!(merge_blocker("TASK-0000").unwrap().contains("re-key"));
        assert!(merge_blocker("ABC-1").is_none());
    }

    #[test]
    fn key_shapes() {
        assert!(is_valid_key("ABC-123"));
        assert!(is_valid_key("TASK-0000"));
        assert!(is_real_key("ABC-123"));
        assert!(!is_real_key("TASK-0000"));
        assert!(!is_valid_key("abc-123"));
        assert!(!is_valid_key("ABC-"));
        assert!(!is_valid_key("ABC123"));
    }

    #[test]
    fn slugs_and_branch_names() {
        assert_eq!(slugify("Add a  Rate-Limiter!"), "add-a-rate-limiter");
        assert_eq!(slugify("!!!"), "work");
        assert_eq!(slugify(&"a".repeat(60)).len(), 40);
        assert_eq!(
            branch_name("ABC-12", "Fix the thing"),
            "feature/ABC-12-fix-the-thing"
        );
    }

    #[test]
    fn the_default_branch_has_the_key_in_upper_case_and_the_whole_title() {
        // J4: the repos' hooks require `feature/<KEY>-<n>-...` with the key upper-case. 2026-10-23: the slug is the title verbatim.
        assert_eq!(
            branch_name("ABC-123", "Add a rate limiter to the widget API"),
            "feature/ABC-123-add-a-rate-limiter-to-the-widget-api"
        );
        assert_eq!(slug_words("  Fix   the thing! "), "fix-the-thing");
        assert_eq!(slug_words("!!!"), "work");
    }

    #[test]
    fn a_custom_pattern_fills_ticket_lower_ticket_and_slug() {
        assert_eq!(
            render_branch("users/{ticket}/{slug}", "ABC-7", "Fix it now"),
            "users/abc-7/fix-it-now"
        );
        assert_eq!(render_branch("", "ABC-7", "Fix it"), "feature/ABC-7-fix-it");
        assert_eq!(
            render_branch("bugfix/{TICKET}", "abc-7", "x"),
            "bugfix/ABC-7"
        );
    }

    #[test]
    fn a_pattern_that_cannot_name_a_branch_is_refused() {
        assert!(branch_pattern_problem("feature/{TICKET}-{slug}").is_none());
        assert!(
            branch_pattern_problem("feature/{slug}").is_some(),
            "must name the ticket"
        );
        assert!(branch_pattern_problem("feature/ {TICKET}").is_some());
        assert!(branch_pattern_problem("../{TICKET}").is_some());
        assert!(branch_pattern_problem("-{TICKET}").is_some());
        assert!(branch_pattern_problem("{TICKET};rm").is_some());
    }

    #[test]
    fn re_keying_a_task_branch_keeps_the_case_the_branch_used_and_follows_the_pattern_otherwise() {
        let upper = plan_rekey(
            "TASK-0000",
            "ABC-123",
            "feature/TASK-0000-add-limiter",
            "Add limiter",
            None,
        )
        .unwrap();
        assert_eq!(upper.new_branch, "feature/ABC-123-add-limiter");
        let with_pattern = plan_rekey_with_pattern(
            "work/{TICKET}-{slug}",
            "TASK-0000",
            "ABC-123",
            "hand-named",
            "Add limiter now",
            None,
        )
        .unwrap();
        assert_eq!(with_pattern.new_branch, "work/ABC-123-add-limiter-now");
        assert!(
            plan_rekey_with_pattern("no-ticket", "TASK-0000", "ABC-123", "b", "t", None).is_err()
        );
    }

    #[test]
    fn rekey_renames_the_branch_prefix_and_the_pr_title() {
        let plan = plan_rekey(
            "TASK-0000",
            "ABC-123",
            "jobs/task-0000-add-limiter",
            "Add limiter",
            Some("[TASK-0000] Add limiter"),
        )
        .unwrap();
        assert_eq!(plan.new_branch, "jobs/abc-123-add-limiter");
        assert_eq!(plan.new_pr_title, "[ABC-123] Add limiter");
    }

    #[test]
    fn rekey_of_an_adopted_branch_builds_the_conventional_name() {
        let plan = plan_rekey("TASK-0000", "ABC-123", "feature/x", "Add limiter", None).unwrap();
        assert_eq!(plan.new_branch, "feature/ABC-123-add-limiter");
        assert_eq!(plan.new_pr_title, "[ABC-123] - Add limiter");
    }

    #[test]
    fn rekey_refuses_a_real_old_key_and_a_placeholder_new_key() {
        assert!(plan_rekey("ABC-1", "ABC-2", "b", "t", None).is_err());
        assert!(plan_rekey("TASK-0000", "TASK-0000", "b", "t", None).is_err());
        assert!(plan_rekey("TASK-0000", "nope", "b", "t", None).is_err());
    }

    #[test]
    fn the_promotion_decision_has_three_options_none_reaching_the_agent() {
        let d = build_promotion_decision("jobs/task-0000-x", "Add limiter");
        assert_eq!(d.kind, DecisionKind::AdHocPromotion);
        assert!(d.has_exactly_one_recommended());
        assert!(d.no_option_reaches_the_coding_agent());
        let actions: Vec<DecisionAction> = d.options.iter().map(|o| o.action).collect();
        assert_eq!(
            actions,
            [
                DecisionAction::SuggestExistingTicket,
                DecisionAction::LinkExistingTicket,
                DecisionAction::CreateTicketInJira
            ]
        );
        let labels: Vec<&str> = d.options.iter().map(|o| o.label.as_str()).collect();
        assert_eq!(
            labels,
            [
                "Suggestion of existing ticket",
                "Link to Jira ticket",
                "Create new one"
            ]
        );
        let json = serde_json::to_value(&d).unwrap();
        assert_eq!(json["options"][0]["action"], "suggest_existing_ticket");
        assert_eq!(d.ticket_id, "TASK-0000");
    }
}
