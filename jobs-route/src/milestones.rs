//! Per-repo milestones. Each routed repo gets Implement / Test / PR (same
//! shape as the single-repo plan in `jobs-pipeline`'s `dev::plan`), chained
//! inside the repo. Across repos, a repo's Implement depends on the PR
//! milestone of every routed repo it `dependsOn`, so the plan's order is the
//! landing order. Repos are emitted dependencies-first.

use std::fmt;

use jobs_plan::{NewMilestone, Plan, PlanError};

use crate::routing::{RouteConfig, Routing};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanBuildError {
    /// The routed repos' `dependsOn` forms a cycle (names listed).
    DependencyCycle(Vec<String>),
    NothingRouted,
    Plan(PlanError),
}

impl fmt::Display for PlanBuildError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PlanBuildError::DependencyCycle(r) => {
                write!(f, "repo dependsOn cycle among: {}", r.join(", "))
            }
            PlanBuildError::NothingRouted => write!(f, "the ticket routed to no repo"),
            PlanBuildError::Plan(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for PlanBuildError {}

pub fn milestone_id(repo: &str, step: &str) -> String {
    format!("{repo}:{step}")
}

/// Build the multi-repo plan for a routed ticket.
pub fn build_plan(config: &RouteConfig, routing: &Routing) -> Result<Plan, PlanBuildError> {
    if routing.routes.is_empty() {
        return Err(PlanBuildError::NothingRouted);
    }
    let routed: Vec<&str> = routing.routes.iter().map(|r| r.repo.as_str()).collect();
    let deps_of = |repo: &str| -> Vec<String> {
        config
            .repos
            .iter()
            .find(|r| r.name == repo)
            .map(|r| {
                r.depends_on
                    .iter()
                    .filter(|d| routed.contains(&d.as_str()) && d.as_str() != repo)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    };

    // Kahn's algorithm, stable in routing order.
    let mut order: Vec<String> = Vec::new();
    let mut remaining: Vec<String> = routed.iter().map(|s| s.to_string()).collect();
    while !remaining.is_empty() {
        let next = remaining
            .iter()
            .position(|r| deps_of(r).iter().all(|d| order.contains(d)));
        match next {
            Some(i) => order.push(remaining.remove(i)),
            None => return Err(PlanBuildError::DependencyCycle(remaining)),
        }
    }

    let mut ms = Vec::new();
    for repo in &order {
        let route = routing.routes.iter().find(|r| &r.repo == repo).unwrap();
        let files = if route.files.is_empty() {
            "no files named in the ticket for this repo".to_string()
        } else {
            route.files.join(", ")
        };
        let upstream: Vec<String> = deps_of(repo)
            .iter()
            .map(|d| milestone_id(d, "pr"))
            .collect();
        ms.push(NewMilestone {
            id: milestone_id(repo, "implement"),
            name: format!("{repo}: Implement"),
            breakpoint: format!("the diff in {repo} touches every planned file: {files}"),
            repo: Some(repo.clone()),
            deps: upstream,
        });
        ms.push(NewMilestone {
            id: milestone_id(repo, "test"),
            name: format!("{repo}: Test"),
            breakpoint: format!("{repo}'s own test command exits 0 on the branch"),
            repo: Some(repo.clone()),
            deps: vec![milestone_id(repo, "implement")],
        });
        ms.push(NewMilestone {
            id: milestone_id(repo, "pr"),
            name: format!("{repo}: PR"),
            breakpoint: format!("a PR is opened in {repo} from a branch with real commits"),
            repo: Some(repo.clone()),
            deps: vec![milestone_id(repo, "test")],
        });
    }
    Plan::create(
        ms,
        &format!(
            "routed {} to {} repo(s): {}",
            routing.ticket,
            order.len(),
            order.join(", ")
        ),
    )
    .map_err(PlanBuildError::Plan)
}
