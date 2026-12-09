//! Deterministic ticket -> repo routing. Rules, applied to every configured
//! repo in config order; a repo is routed when at least one rule fires:
//!
//! 1. named: a `repo:<name>` label or token in the text (full `owner/name`
//!    or the short name);
//! 2. label: a ticket label equals one of the repo's `labels`
//!    (case-insensitive);
//! 3. path: a backtick-quoted file path starts with one of the repo's
//!    `pathPrefixes`;
//! 4. keyword: one of the repo's `keywords` appears as a whole word in the
//!    title or description (case-insensitive).
//!
//! When nothing fires and the config names a `defaultRepo`, the ticket goes
//! there. A repo that is *named* but absent from the config is returned in
//! `unrouted`, which is what triggers the probe-and-propose path.

use serde::{Deserialize, Serialize};

use crate::short_name;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepoConfig {
    pub name: String,
    /// Local checkout, used by the drift check and the probe.
    pub path: Option<String>,
    pub path_prefixes: Vec<String>,
    pub labels: Vec<String>,
    pub keywords: Vec<String>,
    /// Repos (by name) whose work must land first.
    pub depends_on: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RouteConfig {
    pub repos: Vec<RepoConfig>,
    pub default_repo: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RouteTicket {
    pub id: String,
    pub title: String,
    pub description: String,
    pub labels: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoRoute {
    pub repo: String,
    pub reasons: Vec<String>,
    /// Backtick-quoted files in the ticket that belong to this repo.
    pub files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Routing {
    pub ticket: String,
    pub routes: Vec<RepoRoute>,
    /// Repos the ticket names that are not in the config.
    pub unrouted: Vec<String>,
}

fn backtick_files(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (i, part) in text.split('`').enumerate() {
        if i % 2 == 1
            && !part.is_empty()
            && !part.chars().any(char::is_whitespace)
            && part.contains('/')
            && part.rsplit('/').next().is_some_and(|l| l.contains('.'))
            && !out.iter().any(|f| f == part)
        {
            out.push(part.to_string());
        }
    }
    out
}

/// Every `repo:<name>` named by labels or text, in first-seen order.
fn named_repos(ticket: &RouteTicket) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |n: &str| {
        let n = n.trim_matches(|c: char| !(c.is_alphanumeric() || "/-_.".contains(c)));
        if !n.is_empty() && !out.iter().any(|x| x.eq_ignore_ascii_case(n)) {
            out.push(n.to_string());
        }
    };
    for l in &ticket.labels {
        if let Some(n) = l.strip_prefix("repo:") {
            push(n);
        }
    }
    for text in [&ticket.title, &ticket.description] {
        for tok in text.split_whitespace() {
            if let Some(n) = tok.strip_prefix("repo:") {
                push(n);
            }
        }
    }
    out
}

fn has_word(haystack_lower: &str, word_lower: &str) -> bool {
    if word_lower.is_empty() {
        return false;
    }
    let mut start = 0;
    while let Some(pos) = haystack_lower[start..].find(word_lower) {
        let s = start + pos;
        let e = s + word_lower.len();
        let before_ok = haystack_lower[..s]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_alphanumeric());
        let after_ok = haystack_lower[e..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_alphanumeric());
        if before_ok && after_ok {
            return true;
        }
        start = e;
    }
    false
}

fn matches_repo(name: &str, cfg: &str) -> bool {
    name.eq_ignore_ascii_case(cfg) || name.eq_ignore_ascii_case(short_name(cfg))
}

pub fn route(config: &RouteConfig, ticket: &RouteTicket) -> Routing {
    let named = named_repos(ticket);
    let files = {
        let mut f = backtick_files(&ticket.title);
        for x in backtick_files(&ticket.description) {
            if !f.contains(&x) {
                f.push(x);
            }
        }
        f
    };
    let text = format!("{}\n{}", ticket.title, ticket.description).to_lowercase();

    let mut routes: Vec<RepoRoute> = Vec::new();
    for repo in &config.repos {
        let mut reasons = Vec::new();
        let mut repo_files = Vec::new();
        if named.iter().any(|n| matches_repo(n, &repo.name)) {
            reasons.push("named in the ticket (repo:)".to_string());
        }
        for l in &ticket.labels {
            if repo.labels.iter().any(|x| x.eq_ignore_ascii_case(l)) {
                reasons.push(format!("label '{l}'"));
            }
        }
        for f in &files {
            if let Some(p) = repo
                .path_prefixes
                .iter()
                .find(|p| !p.is_empty() && f.starts_with(p.as_str()))
            {
                if repo_files.is_empty() {
                    reasons.push(format!("path prefix '{p}'"));
                }
                repo_files.push(f.clone());
            }
        }
        for k in &repo.keywords {
            if has_word(&text, &k.to_lowercase()) {
                reasons.push(format!("keyword '{k}'"));
            }
        }
        if !reasons.is_empty() {
            routes.push(RepoRoute {
                repo: repo.name.clone(),
                reasons,
                files: repo_files,
            });
        }
    }

    if routes.is_empty() {
        if let Some(d) = &config.default_repo {
            if config.repos.iter().any(|r| &r.name == d) {
                routes.push(RepoRoute {
                    repo: d.clone(),
                    reasons: vec!["default repo (no rule fired)".to_string()],
                    files: Vec::new(),
                });
            }
        }
    }

    let unrouted = named
        .into_iter()
        .filter(|n| !config.repos.iter().any(|r| matches_repo(n, &r.name)))
        .collect();

    Routing {
        ticket: ticket.id.clone(),
        routes,
        unrouted,
    }
}

/// F5: the repos a ticket is *ambiguous* between: two or more routes with the
/// same (top) rank, where the ticket did not name a repo (`repo:`) and no
/// `dependsOn` order between them says they are a deliberate multi-repo
/// change. Rank is the number of rules that fired. Empty when not ambiguous.
pub fn tied_top(config: &RouteConfig, routing: &Routing) -> Vec<String> {
    if routing.routes.len() < 2 || !routing.unrouted.is_empty() {
        return Vec::new();
    }
    let named = |r: &RepoRoute| {
        r.reasons
            .iter()
            .any(|x| x.starts_with("named in the ticket"))
    };
    if routing.routes.iter().any(named) {
        return Vec::new();
    }
    let top = routing
        .routes
        .iter()
        .map(|r| r.reasons.len())
        .max()
        .unwrap_or(0);
    let tied: Vec<&RepoRoute> = routing
        .routes
        .iter()
        .filter(|r| r.reasons.len() == top)
        .collect();
    if tied.len() < 2 {
        return Vec::new();
    }
    let ordered = |a: &str, b: &str| {
        config
            .repos
            .iter()
            .any(|r| r.name == a && r.depends_on.iter().any(|d| matches_repo(d, b)))
    };
    for a in &tied {
        for b in &tied {
            if a.repo != b.repo && ordered(&a.repo, &b.repo) {
                return Vec::new();
            }
        }
    }
    tied.iter().map(|r| r.repo.clone()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> RouteConfig {
        RouteConfig {
            repos: vec![
                RepoConfig {
                    name: "acme/api".into(),
                    path_prefixes: vec!["api/".into()],
                    keywords: vec!["endpoint".into()],
                    ..Default::default()
                },
                RepoConfig {
                    name: "acme/web".into(),
                    labels: vec!["frontend".into()],
                    ..Default::default()
                },
            ],
            default_repo: Some("acme/web".into()),
        }
    }

    #[test]
    fn keyword_is_a_whole_word() {
        let t = RouteTicket {
            id: "T-1".into(),
            title: "endpoints list".into(),
            ..Default::default()
        };
        assert!(route(&cfg(), &t)
            .routes
            .iter()
            .all(|r| r.repo != "acme/api"));
    }

    #[test]
    fn equal_rank_routes_are_a_tie_unless_named_or_ordered() {
        let mut c = cfg();
        c.repos[1].keywords = vec!["endpoint".into()];
        let t = RouteTicket {
            id: "T-3".into(),
            title: "an endpoint".into(),
            ..Default::default()
        };
        let r = route(&c, &t);
        assert_eq!(tied_top(&c, &r), ["acme/api", "acme/web"]);
        // A dependsOn order makes it a deliberate multi-repo change.
        c.repos[0].depends_on = vec!["acme/web".into()];
        assert!(tied_top(&c, &route(&c, &t)).is_empty());
        // Naming a repo is a decision, not a tie.
        c.repos[0].depends_on.clear();
        let named = RouteTicket {
            id: "T-4".into(),
            title: "an endpoint repo:acme/api".into(),
            ..Default::default()
        };
        assert!(tied_top(&c, &route(&c, &named)).is_empty());
    }

    #[test]
    fn default_repo_catches_the_rest() {
        let t = RouteTicket {
            id: "T-2".into(),
            title: "tidy".into(),
            ..Default::default()
        };
        assert_eq!(route(&cfg(), &t).routes[0].repo, "acme/web");
    }
}
