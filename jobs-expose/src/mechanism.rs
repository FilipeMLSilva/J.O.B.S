//! The read-only description of the mechanism the Mechanism view shows: the
//! pipeline stages per mode, each role with its prompt file, its model and its
//! edited/default state, and the repos -> profile -> model -> code destination
//! map. When the exposed folder is loaded everything comes from its files (the
//! manifest hashes say what was edited, the loader's warnings say what fell
//! back); otherwise the built-in definitions are shown with the same layout.

use serde::Serialize;

use crate::config::{repo_file_stem, USER_PICK, WRITTEN_BY_LOCAL};
use crate::prompts::{self, PROMPTS};
use crate::registry;

pub const YOUR_PICK: &str = "your pick";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StageRow {
    pub id: &'static str,
    pub label: &'static str,
    /// The prompt (role) the stage asks a model with; `None` for a stage that never calls one.
    pub role: Option<&'static str>,
    pub note: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeRow {
    pub id: &'static str,
    pub title: &'static str,
    pub stages: Vec<StageRow>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleRow {
    pub id: String,
    pub title: String,
    pub purpose: String,
    /// `prompts/<id>.prompt.md`
    pub file: String,
    pub model: String,
    /// `summarize`, `light` or `development`; `None` for the wizard probe, which uses your pick.
    pub model_role: Option<String>,
    /// `built-in` (contained mode), `default`, `edited` or `fell-back`
    pub state: String,
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRow {
    pub role: String,
    pub file: String,
    pub state: String,
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoRow {
    pub name: String,
    /// `repos/<owner>__<repo>.md` when a valid profile is loaded.
    pub profile: Option<String>,
    pub agent: String,
    pub model: String,
    /// `coding-agent` or `local`
    pub code_destination: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mechanism {
    pub exposed: bool,
    pub root: Option<String>,
    pub modes: Vec<ModeRow>,
    pub roles: Vec<RoleRow>,
    pub agents: Vec<AgentRow>,
    pub repos: Vec<RepoRow>,
    pub default_repo: Option<String>,
    pub fell_back: Vec<registry::Warning>,
    pub edited_count: usize,
}

fn stage(
    id: &'static str,
    label: &'static str,
    role: Option<&'static str>,
    note: &'static str,
) -> StageRow {
    StageRow {
        id,
        label,
        role,
        note,
    }
}

/// The built-in pipeline stages per mode, in the order a run takes them.
pub fn modes() -> Vec<ModeRow> {
    vec![
        ModeRow {
            id: "dev",
            title: "Dev mode",
            stages: vec![
                stage(
                    "research",
                    "Research",
                    None,
                    "From Jira; never written to. Every run works in its own git worktree on its ticket branch (next to the repo, or under jobs.pipeline.worktreeRoot), so your open folder is never switched and never needs to be clean. It fetches first and cuts the branch from the fresh origin/<default> (or reuses the run's worktree and fast-forwards it); no network is a warning. A branch that cannot fast-forward, or ad-hoc work that does not apply on the fresh default branch, is a Needs-you stop that names the files; nothing is merged, rebased, stashed, reset or forced. After a delivered run the worktree is removed only when its branch is pushed, nothing is uncommitted and no window has it open (jobs.pipeline.cleanupWorktrees). No model call. In a NEW worktree the repo's own install command always runs: the repo profile's install:, else the lockfile (npm ci, pnpm install --frozen-lockfile, yarn install --immutable, bun install --frozen-lockfile); no lockfile means none. Its output tail goes in the trace; a failure stops the run with a breakage report. Tunables: install.timeoutMs. No model call. Background for the ticket, read before the model is asked: Jira comments, linked issues, sub-tasks and attachments, the ticket archive and the docs index (the Review dispatch also gets the criteria). Everything fetched is untrusted data: secret-scanned, injection-labelled, fenced and capped, never an instruction. Archive and docs return nothing under their relevance floor. Tunables: research.timeoutMs, research.dev.totalMaxChars, research.refine.totalMaxChars, research.review.totalMaxChars, research.perSourceMaxChars, research.archive.minTermPct, research.docs.minScore.",
                ),
                stage(
                    "planning",
                    "Planning",
                    None,
                    "A written plan (the files, the approach, which criterion each part serves, the risks and the test plan) from the plan model: Opus, probed like every role, with a fallback to Sonnet and a logged note when it is not listed. You approve it: Yes, Answer in chat (the planner revises it), or No. Skippable with jobs.autonomous.skip.planning (Planning still runs). No code is written or edited here.",
                ),
                stage(
                    "development",
                    "Development",
                    Some("dev-agent"),
                    "The developer agent (Sonnet) edits the run's own worktree, following the approved plan and the candidate files. Nothing is committed: the worktree holds the uncommitted work from here to Commit and Push, and every fix round edits it.",
                ),
                stage(
                    "validation",
                    "Validation",
                    None,
                    "You review the code change (the diff, with the +/- of every file): Yes, Answer in chat (back to Development with your instructions), or No. Skippable with jobs.autonomous.skip.validation; skipped, it is not on the lifecycle bar at all.",
                ),
                stage(
                    "tests",
                    "Tests",
                    Some("dev-agent"),
                    "The developer agent writes or updates automated tests so every acceptance criterion is covered, in the repository's own test setup. Nothing is asked.",
                ),
                stage(
                    "checks",
                    "Checks",
                    None,
                    "The repo's lint and typecheck, every test suite it has, and the criteria checker (a verdict per criterion, read against the real files). A failure goes back to Development for a bounded number of fix rounds.",
                ),
                stage(
                    "docs",
                    "Documentation",
                    None,
                    "Mandatory where the repository has a documentation structure (J.O.B.S's docs/generated/, or its own docs folder mirroring the sources, adopted as it is), right before the commit: the documents of the files the branch touched. A file whose document already carries its source's hash is not re-documented; new documents come from the docs generator, existing ones of an adopted folder are updated in their own structure (docs-update). The cost is quoted first (one plan per file) and asked once as 'Update docs for N touched files (~N model requests)?'. The documents are secret-scanned and go out in the ONE commit of Commit and Push; nothing changed means no change and no cost. Declined or not written, nothing is pushed and no pull request opens: Resume asks again. A repository with no structure gets no document piecemeal; a documentation ticket is suggested, whose run documents the whole repository. Tunables: docs.maxFiles.",
                ),
                stage(
                    "commit-push",
                    "Commit & Push",
                    None,
                    "ONE question for every repo: Commit and push N files in R repos? The commit runs each repository's own hooks (never bypassed; a hook that rejects goes back to Development), then each branch is pushed (pre-push hooks run, nothing is forced). Skippable with jobs.autonomous.skip.commitPush.",
                ),
                stage(
                    "pr",
                    "PR",
                    None,
                    "Opens the pull request (or reuses the open one for the branch), then moves the Jira ticket to In Review. Asked first; skippable with jobs.autonomous.skip.pr. Merge is never part of the run: only your own click merges.",
                ),
                stage(
                    "refine",
                    "Refine the ticket",
                    Some("dev-refine"),
                    "One model call.",
                ),
                stage(
                    "review",
                    "Review draft",
                    Some("review-draft"),
                    "A draft; nothing is posted without approval.",
                ),
                stage(
                    "recheck",
                    "Viewer: Re-check a PR",
                    Some("recheck"),
                    "A verdict per earlier comment; a draft, posted only through the approval port.",
                ),
                stage(
                    "assign-start",
                    "Viewer: Assign to me and start",
                    None,
                    "One Jira write (assign, then the mapped In Progress transition) behind the approval port; unknown transitions ask once.",
                ),
                stage(
                    "promote",
                    "Viewer: promote ad-hoc work to a ticket",
                    Some("ticket-match"),
                    "Key in the branch or commits, then a Jira keyword search; a model ranks only when you ask.",
                ),
                stage(
                    "ticket-draft",
                    "Viewer: draft a ticket (PO hand-off)",
                    Some("ticket-draft"),
                    "The one PO-mode write, behind the approval port; it waits first while a decision is pending, then returns to Dev.",
                ),
                stage(
                    "notify",
                    "Notifications: toast, bell, quick actions",
                    None,
                    "Every Inbox event raises a toast that never blocks a run; the bell keeps the history; a quick action runs in the background and ends in a draft that asks before posting.",
                ),
            ],
        },
        ModeRow {
            id: "po",
            title: "PO mode",
            stages: vec![
                stage(
                    "check",
                    "Check the story",
                    Some("story-propose"),
                    "Gaps and edge cases; each answer re-verified in code.",
                ),
                stage(
                    "create",
                    "Create a story",
                    Some("story-create"),
                    "Given/When/Then from a raw idea.",
                ),
                stage(
                    "backlog-refine",
                    "Refine a new backlog ticket first",
                    Some("story-propose"),
                    "A new backlog ticket raises a toast; Refine waits for running work, runs this check in PO mode and keeps the ambiguities against the ticket. Start development warns when some are open.",
                ),
            ],
        },
        ModeRow {
            id: "other",
            title: "Everywhere else",
            stages: vec![
                stage(
                    "docs",
                    "Generate docs",
                    Some("docs-generate"),
                    "Technical and non-technical sections.",
                ),
                stage(
                    "docs-update",
                    "Update an adopted document",
                    Some("docs-update"),
                    "A repository's own documentation, kept up to date in its own structure when its source changes.",
                ),
                stage(
                    "chat",
                    "@jobs chat",
                    Some("chat-system"),
                    "The chat participant's framing.",
                ),
                stage(
                    "summaries",
                    "Inbox and notification summaries",
                    Some("event-summary"),
                    "The summarize model, one small request per poll with news; the deterministic template on any failure.",
                ),
                stage(
                    "merge-comment",
                    "Jira: the note on a merged ticket",
                    Some("merge-comment"),
                    "The summarize model drafts 2-3 plain sentences for non-developers; you approve it first. A fixed plain sentence on any failure or when the draft has code words.",
                ),
                stage(
                    "acc-deduce",
                    "Tickets: propose acceptance criteria",
                    Some("acc-deduce"),
                    "Only when you ask, and only for a ticket with none written down: the summarize model proposes them, shown as a proposal. The field, the description heading and a checklist are read first, with no model.",
                ),
                stage(
                    "double-check",
                    "Tickets: double-check before starting",
                    Some("double-check"),
                    "One short pass: the PO story checker's questions, a light look at the code, then this prompt. Never writes to Jira without asking, never blocks; the rules alone answer if the model cannot.",
                ),
                stage(
                    "setup-propose",
                    "Wizard: propose the setup",
                    Some("setup-propose"),
                    "Inspection finds the candidates first (gh hosts, git remotes, the Jira address); the light model only picks between them and phrases the summary. Nothing is applied before one confirm.",
                ),
                stage(
                    "prescreen",
                    "Viewer: was my comment addressed? (pre-screen)",
                    Some("addressed-check"),
                    "The light model, before a Re-check; the deterministic file check on any failure. A draft only.",
                ),
                stage(
                    "context-template",
                    "Chat: what survives a compaction",
                    Some("context-template"),
                    "The fixed template put back in front of an item's chat after a reload or a compaction. Every item has its own chat and its own copy.",
                ),
                stage(
                    "context-summary",
                    "Chat: rolling summary (compaction)",
                    Some("context-summary"),
                    "The summarize model folds the long chat when you confirm; a mechanical summary on any failure. Never mid-task.",
                ),
                stage(
                    "topic-tiebreak",
                    "Chat: did the work leave this item? (tie-breaker)",
                    Some("topic-tiebreak"),
                    "The light model, only when the deterministic signals cannot tell; it feeds a compaction proposal.",
                ),
                stage(
                    "handoff-brief",
                    "Handoff: the brief a role agent receives",
                    Some("handoff-brief"),
                    "Goal, inputs, constraints, milestones, report shape and size cap. A fresh handoff for the same role and ticket is resumed.",
                ),
                stage(
                    "handoff-report",
                    "Handoff: the report a role agent returns",
                    Some("handoff-report"),
                    "A short entry in the chat that handed the work over; the full transcript stays on disk, linked from it.",
                ),
                stage(
                    "wizard",
                    "Wizard probe",
                    Some("wizard-probe"),
                    "Proves Copilot is reachable.",
                ),
            ],
        },
    ]
}

/// The mechanism as it is now. `exposed` is true only when an exposed folder is
/// loaded; otherwise the built-in definitions are described, read-only.
pub fn describe() -> Mechanism {
    let exposed = registry::is_active();
    let edited: Vec<String> = registry::active_overrides()
        .into_iter()
        .map(|o| o.file)
        .collect();
    let warnings = registry::warnings();
    let models = if exposed {
        registry::models_config()
    } else {
        None
    };
    let state_of = |rel: &str| -> (String, Option<String>) {
        if !exposed {
            return ("built-in".into(), None);
        }
        if let Some(w) = warnings.iter().find(|w| w.file == rel) {
            return ("fell-back".into(), Some(w.problem.clone()));
        }
        if edited.iter().any(|e| e == rel) {
            ("edited".into(), None)
        } else {
            ("default".into(), None)
        }
    };
    let roles = PROMPTS
        .iter()
        .map(|p| {
            let file = format!("prompts/{}", prompts::file_name(p.id));
            let (state, problem) = state_of(&file);
            RoleRow {
                id: p.id.to_string(),
                title: p.title.to_string(),
                purpose: p.purpose.to_string(),
                model: models
                    .as_ref()
                    .and_then(|m| m.model_for(p.id))
                    .or_else(|| {
                        let role = prompts::model_role_of(p.id)?;
                        match models.as_ref() {
                            Some(m) => m.model_for_model_role(role),
                            None => {
                                crate::config::ModelsConfig::shipped().model_for_model_role(role)
                            }
                        }
                    })
                    .unwrap_or_else(|| YOUR_PICK.to_string()),
                model_role: prompts::model_role_of(p.id).map(str::to_string),
                file,
                state,
                problem,
            }
        })
        .collect();
    let agents = ["dev", "po", "reviewer", "docs", "viewer"]
        .iter()
        .map(|role| {
            let file = format!("agents/{role}.agent.md");
            let (state, problem) = state_of(&file);
            AgentRow {
                role: (*role).to_string(),
                file,
                state,
                problem,
            }
        })
        .collect();
    let cfg = if exposed {
        registry::repos_config()
    } else {
        None
    };
    let repos = cfg
        .as_ref()
        .map(|c| {
            c.repos
                .iter()
                .map(|r| RepoRow {
                    name: r.name.clone(),
                    profile: registry::profile_for(&r.name)
                        .map(|_| format!("repos/{}.md", repo_file_stem(&r.name))),
                    agent: format!("agents/{}.agent.md", r.agent),
                    model: r
                        .model
                        .clone()
                        .filter(|m| !m.trim().is_empty() && !m.eq_ignore_ascii_case(USER_PICK))
                        .unwrap_or_else(|| YOUR_PICK.to_string()),
                    code_destination: if r.code_written_by == WRITTEN_BY_LOCAL {
                        "local".into()
                    } else {
                        "coding-agent".into()
                    },
                })
                .collect()
        })
        .unwrap_or_default();
    Mechanism {
        exposed,
        root: registry::root().map(|r| r.to_string_lossy().to_string()),
        modes: modes(),
        roles,
        agents,
        repos,
        default_repo: cfg.and_then(|c| c.default_repo),
        fell_back: if exposed { warnings } else { Vec::new() },
        edited_count: if exposed { edited.len() } else { 0 },
    }
}
