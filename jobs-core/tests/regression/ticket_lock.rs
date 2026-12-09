//! The cross-process ticket lock (J.O.B.S has one run per ticket across processes). Real processes, real OS locks: the holder
//! is this very test binary started again on `holder_child`, which takes the lock, says so, and waits to be killed.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use jobs_core::ticket_lock::{acquire, refusal, Acquired};

const CHILD_ENV: &str = "JOBS_TICKET_LOCK_CHILD";

/// Not a test of its own: it is the holder process the tests below start. Without the variable it does nothing.
#[test]
fn holder_child() {
    let Ok(spec) = std::env::var(CHILD_ENV) else {
        return;
    };
    let (storage, ticket) = spec.rsplit_once('|').expect("storage|ticket");
    let Acquired::Held(_lock) = acquire(storage, ticket).expect("lock folder usable") else {
        panic!("child could not take the lock")
    };
    println!("LOCKED {}", std::process::id());
    std::thread::sleep(Duration::from_secs(120));
}

include!("../support/scratch.rs");

fn storage(name: &str) -> String {
    let d = std::env::temp_dir().join(format!(
        "jobs-lock-regression-{name}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    scratch_register(d).to_string_lossy().to_string()
}

// Every caller kills and waits for the child it gets back.
#[allow(clippy::zombie_processes)]
fn spawn_holder(storage: &str, ticket: &str) -> (Child, u32) {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([
            "ticket_lock::holder_child",
            "--exact",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(CHILD_ENV, format!("{storage}|{ticket}"))
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    for line in lines.by_ref() {
        // The harness prints "test <name> ... " first, so the marker is not at the start of the line.
        if let Some((_, pid)) = line.unwrap().split_once("LOCKED ") {
            let pid = pid.trim().parse().unwrap();
            // Keep draining so the child never blocks on a full pipe.
            std::thread::spawn(move || lines.for_each(drop));
            return (child, pid);
        }
    }
    panic!("the holder process never reported the lock");
}

/// The OS frees a killed process's lock a moment after the process is gone.
fn acquire_within(storage: &str, ticket: &str, secs: u64) -> Acquired {
    let end = Instant::now() + Duration::from_secs(secs);
    loop {
        match acquire(storage, ticket).unwrap() {
            Acquired::Busy(_) if Instant::now() < end => {
                std::thread::sleep(Duration::from_millis(100))
            }
            other => return other,
        }
    }
}

#[test]
fn a_second_process_on_a_held_ticket_is_refused_naming_the_holder_and_other_tickets_are_free() {
    let s = storage("two");
    let (mut child, pid) = spawn_holder(&s, "ABC-7");
    let Acquired::Busy(Some(holder)) = acquire(&s, "ABC-7").unwrap() else {
        panic!("second taker should be refused")
    };
    assert_eq!(holder.pid, pid);
    assert!(!holder.host.is_empty() && holder.started_at.ends_with('Z'));
    let text = refusal("ABC-7", Some(&holder));
    assert!(
        text.contains(&format!("PID {pid}"))
            && text.contains(&holder.host)
            && text.contains(&holder.started_at),
        "{text}"
    );
    assert!(
        text.contains("Wait") && text.contains("Stop") && text.contains("nothing was written"),
        "{text}"
    );
    assert!(
        matches!(acquire(&s, "ABC-8").unwrap(), Acquired::Held(_)),
        "a different ticket is never blocked"
    );
    child.kill().unwrap();
    let _ = child.wait();
}

#[test]
fn when_the_owner_is_killed_the_lock_is_reclaimed_with_a_note() {
    let s = storage("kill");
    let (mut child, pid) = spawn_holder(&s, "ABC-7");
    child.kill().unwrap();
    let _ = child.wait();
    let Acquired::Held(lock) = acquire_within(&s, "ABC-7", 10) else {
        panic!("a dead owner must not keep the ticket")
    };
    let note = lock
        .reclaim_note()
        .expect("a reclaim leaves a note for the trace");
    assert!(
        note.contains(&format!("PID {pid}")) && note.contains("reclaimed"),
        "{note}"
    );
}
