//! Stage K, as of no stack is attributed to a shipped agent (the three stack defaults are retired); every repository is unhandled and grouped by signature.

use std::fs;
use std::path::{Path, PathBuf};

use jobs_route::stack::node_manager;
use jobs_route::{classify, scan, Stack, StackId};

include!("../support/scratch.rs");

/// A killed run (no atexit) leaves its folders behind. At the first call of a run, remove `jobs-route-stack-*` folders
/// untouched for over a day. Younger ones are left alone: they may belong to a run still going, or be kept for a look.
fn sweep_stale() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        sweep_older_than(&std::env::temp_dir(), STALE_AFTER);
    });
}

const STALE_AFTER: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// The sweep itself, over one folder: removes the `jobs-route-stack-*` entries there whose last change is older than `day`.
fn sweep_older_than(root: &Path, day: std::time::Duration) {
    let Ok(rd) = fs::read_dir(root) else {
        return;
    };
    for e in rd.flatten() {
        if !e
            .file_name()
            .to_string_lossy()
            .starts_with("jobs-route-stack-")
        {
            continue;
        }
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > day);
        if old {
            let _ = fs::remove_dir_all(e.path());
        }
    }
}

fn tmp(name: &str) -> PathBuf {
    sweep_stale();
    // Unique per process, per call and per moment: parallel mutants and parallel tests never share a folder.
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let d = std::env::temp_dir().join(format!(
        "jobs-route-stack-{}-{t}-{n}-{name}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    scratch_register(d)
}

fn write(dir: &Path, rel: &str, body: &str) {
    let p = dir.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, body).unwrap();
}

#[test]
fn no_repository_is_attributed_to_a_shipped_agent_whatever_it_depends_on() {
    // What used to be claimed as the Next.js backend, React Native or AWS infrastructure is now an ordinary unhandled repo with a plain signature.
    let cases: [(&str, &str, &str); 6] = [
        (
            "package.json",
            "{\"dependencies\":{\"next\":\"14\"}}",
            "node+npm",
        ),
        (
            "package.json",
            "{\"dependencies\":{\"express\":\"4\"}}",
            "node+npm",
        ),
        (
            "package.json",
            "{\"devDependencies\":{\"react-native\":\"0.74\"}}",
            "node+npm",
        ),
        ("pnpm-lock.yaml", "", "unknown"),
        ("main.tf", "", ""),
        ("cdk.json", "{}", ""),
    ];
    for (i, (file, body, sig)) in cases.into_iter().enumerate() {
        let d = tmp(&format!("none-{i}"));
        write(&d, file, body);
        let s = classify(&d);
        assert_eq!(s.id, StackId::Unhandled, "{file}");
        assert!(s.id.agent_name().is_none());
        if !sig.is_empty() {
            assert_eq!(s.signature, sig, "{file}");
        }
    }
    let d = tmp("tf-nested");
    write(&d, "infra/prod/main.tf", "");
    assert_eq!(classify(&d).id, StackId::Unhandled);
}

#[test]
fn other_stacks_are_unhandled_with_a_plain_signature() {
    let cases: [(&str, &str, &str); 7] = [
        ("build.gradle.kts", "", "kotlin+gradle"),
        ("build.gradle", "", "java+gradle"),
        ("pom.xml", "", "java+maven"),
        ("pyproject.toml", "", "python"),
        ("go.mod", "", "go"),
        ("Cargo.toml", "", "rust"),
        ("App.csproj", "", "dotnet"),
    ];
    for (file, body, sig) in cases {
        let d = tmp(&format!("other-{file}"));
        write(&d, file, body);
        let s = classify(&d);
        assert_eq!(s.id, StackId::Unhandled, "{file}");
        assert_eq!(s.signature, sig, "{file}");
        assert!(s.id.agent_name().is_none());
    }
    let d = tmp("empty");
    assert_eq!(classify(&d).signature, "unknown");
    assert_eq!(classify(&d.join("missing")).signature, "unknown");
}

#[test]
fn node_manager_follows_the_lockfile_priority() {
    let d = tmp("pm");
    assert_eq!(node_manager(&d), "npm");
    write(&d, "bun.lockb", "");
    assert_eq!(node_manager(&d), "bun");
    write(&d, "yarn.lock", "");
    assert_eq!(node_manager(&d), "yarn");
    write(&d, "pnpm-lock.yaml", "");
    assert_eq!(node_manager(&d), "pnpm");
}

fn st(id: StackId, sig: &str) -> Stack {
    Stack {
        id,
        signature: sig.into(),
        evidence: vec![],
    }
}

#[test]
fn scan_attributes_nothing_and_groups_by_signature() {
    let repos = vec![
        ("acme/web".to_string(), st(StackId::Unhandled, "node+npm")),
        ("acme/api".to_string(), st(StackId::Unhandled, "node+npm")),
        (
            "acme/svc-b".to_string(),
            st(StackId::Unhandled, "kotlin+gradle"),
        ),
        (
            "acme/svc-a".to_string(),
            st(StackId::Unhandled, "kotlin+gradle"),
        ),
        ("acme/tool".to_string(), st(StackId::Unhandled, "python")),
    ];
    let s = scan(&repos);
    assert_eq!(
        s.attributed.len(),
        0,
        "no repository is attributed to a shipped agent"
    );
    assert_eq!(s.unhandled.len(), 3);
    let next = s
        .unhandled
        .iter()
        .find(|g| g.signature == "node+npm")
        .unwrap();
    assert_eq!(next.repos, vec!["acme/api", "acme/web"]);
    let kt = s
        .unhandled
        .iter()
        .find(|g| g.signature == "kotlin+gradle")
        .unwrap();
    assert_eq!(
        kt.repos,
        vec!["acme/svc-a", "acme/svc-b"],
        "sorted, so the answer is stable"
    );
    assert!(kt.agent.is_none());
    // the same input in another order gives the same answer
    let mut rev = repos.clone();
    rev.reverse();
    assert_eq!(scan(&rev), s);
}

#[test]
fn scan_of_nothing_is_empty() {
    let s = scan(&[]);
    assert!(s.attributed.is_empty() && s.unhandled.is_empty());
}

/// Sets a folder's last-change time to `age` ago (a directory handle needs backup semantics on Windows).
fn make_older(dir: &Path, age: std::time::Duration) {
    let mut opts = fs::OpenOptions::new();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.write(true).custom_flags(0x0200_0000); // FILE_FLAG_BACKUP_SEMANTICS
    }
    #[cfg(not(windows))]
    {
        opts.read(true);
    }
    let f = opts.open(dir).unwrap();
    f.set_modified(std::time::SystemTime::now() - age).unwrap();
}

#[test]
fn sweep_stale_removes_stack_folders_older_than_24_hours_and_keeps_newer_ones() {
    let root = tmp("sweep");
    let three_days = std::time::Duration::from_secs(3 * 24 * 60 * 60);
    let just_over = STALE_AFTER + std::time::Duration::from_secs(60);
    let just_under = STALE_AFTER - std::time::Duration::from_secs(60);
    for (name, age) in [
        ("jobs-route-stack-old3d", Some(three_days)),
        ("jobs-route-stack-just-over", Some(just_over)),
        ("jobs-route-stack-just-under", Some(just_under)),
        ("jobs-route-stack-fresh", None),
        ("unrelated-old3d", Some(three_days)),
    ] {
        let d = root.join(name);
        fs::create_dir_all(d.join("inner")).unwrap();
        fs::write(d.join("inner").join("f.txt"), "x").unwrap();
        if let Some(age) = age {
            make_older(&d, age);
        }
    }
    sweep_older_than(&root, STALE_AFTER);
    assert!(
        !root.join("jobs-route-stack-old3d").exists(),
        "3 days old: removed with its contents"
    );
    assert!(
        !root.join("jobs-route-stack-just-over").exists(),
        "just over 24 h: removed"
    );
    assert!(
        root.join("jobs-route-stack-just-under").exists(),
        "just under 24 h: kept"
    );
    assert!(
        root.join("jobs-route-stack-fresh")
            .join("inner")
            .join("f.txt")
            .exists(),
        "fresh: kept with its contents"
    );
    assert!(
        root.join("unrelated-old3d").exists(),
        "a folder that is not ours is never touched"
    );
    assert_eq!(
        STALE_AFTER.as_secs(),
        24 * 60 * 60,
        "the constant is 24 hours"
    );
}
