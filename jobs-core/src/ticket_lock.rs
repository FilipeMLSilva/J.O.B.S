//! The cross-process ticket lock: two pipeline runs on one ticket never work at the same time, whether they are two CLI
//! processes, the CLI and the editor, or two editor windows. One implementation, in the sidecar: `pipeline/runLive` takes it
//! (a first run and a resume after a decision are both a `runLive` call), so the VS Code path and the headless CLI share it.
//!
//! How it works. `<storage>/locks/<KEY>.lock` is held with an exclusive OS file lock (`File::try_lock`: `LockFileEx` on Windows,
//! `flock` on macOS and Linux). The operating system releases that lock when the owner process ends for any reason, a crash or a
//! kill included, so a dead owner can never leave a ticket stuck and there is no heartbeat to go stale. Beside it,
//! `<KEY>.holder.json` says who holds it (PID, host, start time) so a refused run can name the holder (a Windows lock also blocks
//! reads of the locked file, hence the second file). The holder file is removed on a clean release; finding one left behind by an
//! owner that is gone is how a reclaim is detected, and the run's trace carries a note about it.
//!
//! A refused run writes nothing: it reads the holder file and stops. Different tickets use different files and never block.

use std::fs::{self, File, TryLockError};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use jobs_incident::timestamp::{format_iso8601, unix_now_secs};
use serde::{Deserialize, Serialize};

/// Who holds a ticket's lock.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Holder {
    pub pid: u32,
    pub host: String,
    /// UTC, `2026-10-11T08:00:00Z`.
    #[serde(rename = "startedAt")]
    pub started_at: String,
}

impl Holder {
    fn describe(&self) -> String {
        format!(
            "PID {} on {}, started {}",
            self.pid, self.host, self.started_at
        )
    }
}

/// The outcome of asking for a ticket's lock.
#[derive(Debug)]
pub enum Acquired {
    Held(TicketLock),
    /// Another live process holds it; `None` when it has not written its details yet.
    Busy(Option<Holder>),
}

/// A held ticket lock; dropping it releases the ticket.
#[derive(Debug)]
pub struct TicketLock {
    file: File,
    holder_path: PathBuf,
    reclaimed: Option<String>,
}

impl TicketLock {
    /// A note for the run's trace when the previous owner ended without releasing (crashed or was killed).
    pub fn reclaim_note(&self) -> Option<&str> {
        self.reclaimed.as_deref()
    }
}

impl Drop for TicketLock {
    fn drop(&mut self) {
        // The holder file goes first, then the OS lock (closing the file): a new owner never sees a stale holder.
        let _ = fs::remove_file(&self.holder_path);
        let _ = self.file.unlock();
    }
}

/// The part of a ticket key that is safe in a file name on Windows and macOS.
fn file_stem(ticket: &str) -> String {
    ticket
        .trim()
        .to_uppercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub fn locks_dir(storage_path: &str) -> PathBuf {
    Path::new(storage_path).join("locks")
}

fn holder_file(storage_path: &str, ticket: &str) -> PathBuf {
    locks_dir(storage_path).join(format!("{}.holder.json", file_stem(ticket)))
}

fn read_holder(path: &Path) -> Option<Holder> {
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

/// This machine's name: the environment first, then `hostname` (without a console window on Windows).
fn host_name() -> &'static str {
    static HOST: OnceLock<String> = OnceLock::new();
    HOST.get_or_init(|| {
        for var in ["COMPUTERNAME", "HOSTNAME"] {
            if let Ok(v) = std::env::var(var) {
                if !v.trim().is_empty() {
                    return v.trim().to_string();
                }
            }
        }
        let mut cmd = std::process::Command::new("hostname");
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
        cmd.output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|h| !h.is_empty())
            .unwrap_or_else(|| "an unknown host".to_string())
    })
}

/// Take the lock for `ticket` under `storage_path`. `Err` means the lock folder or file could not be used at all (nothing is held).
pub fn acquire(storage_path: &str, ticket: &str) -> Result<Acquired, String> {
    let dir = locks_dir(storage_path);
    let lock_path = dir.join(format!("{}.lock", file_stem(ticket)));
    let holder_path = holder_file(storage_path, ticket);
    // A run that is refused finds the lock file already there (its holder created it), so it creates nothing.
    fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .map_err(|e| format!("could not open {}: {e}", lock_path.display()))?;
    match file.try_lock() {
        Ok(()) => {}
        Err(TryLockError::WouldBlock) => return Ok(Acquired::Busy(read_holder(&holder_path))),
        Err(TryLockError::Error(e)) => {
            return Err(format!("could not lock {}: {e}", lock_path.display()))
        }
    }
    // We own the lock now. A holder file still here belongs to an owner that ended without releasing it.
    let reclaimed = read_holder(&holder_path).map(|old| {
        format!(
            "ticket lock for {} reclaimed: the previous run ({}) ended without releasing it",
            file_stem(ticket),
            old.describe()
        )
    });
    let me = Holder {
        pid: std::process::id(),
        host: host_name().to_string(),
        started_at: format_iso8601(unix_now_secs()),
    };
    let text = serde_json::to_string(&me).map_err(|e| e.to_string())?;
    let mut out = File::create(&holder_path)
        .map_err(|e| format!("could not write {}: {e}", holder_path.display()))?;
    out.write_all(text.as_bytes())
        .map_err(|e| format!("could not write {}: {e}", holder_path.display()))?;
    Ok(Acquired::Held(TicketLock {
        file,
        holder_path,
        reclaimed,
    }))
}

/// The refusal a second run is shown: names the holder and the next step.
pub fn refusal(ticket: &str, holder: Option<&Holder>) -> String {
    let who = holder.map_or_else(
        || "another J.O.B.S run".to_string(),
        |h| format!("another J.O.B.S run ({})", h.describe()),
    );
    format!(
        "{ticket} is already being worked on by {who}, so nothing was started and nothing was written. Wait for that run to finish, or stop it (\"J.O.B.S: Stop everything\" in the editor, or end that process), then run this again."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../tests/support/scratch.rs");

    fn dir(name: &str) -> String {
        let d = scratch_register(
            std::env::temp_dir().join(format!("jobs-ticket-lock-{name}-{}", std::process::id())),
        );
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d.to_string_lossy().to_string()
    }

    #[test]
    fn a_held_ticket_refuses_a_second_taker_and_names_the_holder() {
        let s = dir("held");
        let Acquired::Held(first) = acquire(&s, "ABC-1").unwrap() else {
            panic!("first should hold")
        };
        assert!(first.reclaim_note().is_none());
        let Acquired::Busy(Some(h)) = acquire(&s, "abc-1").unwrap() else {
            panic!("second should be refused")
        };
        assert_eq!(h.pid, std::process::id());
        let text = refusal("ABC-1", Some(&h));
        assert!(
            text.contains(&format!("PID {}", h.pid))
                && text.contains("Wait")
                && text.contains("Stop")
        );
    }

    #[test]
    fn a_different_ticket_is_never_blocked_and_release_frees_the_ticket() {
        let s = dir("other");
        let Acquired::Held(a) = acquire(&s, "ABC-1").unwrap() else {
            panic!()
        };
        assert!(matches!(acquire(&s, "ABC-2").unwrap(), Acquired::Held(_)));
        drop(a);
        let Acquired::Held(again) = acquire(&s, "ABC-1").unwrap() else {
            panic!("free after release")
        };
        assert!(
            again.reclaim_note().is_none(),
            "a clean release leaves nothing to reclaim"
        );
    }

    #[test]
    fn a_holder_file_left_by_a_dead_owner_is_reclaimed_with_a_note() {
        let s = dir("dead");
        fs::create_dir_all(locks_dir(&s)).unwrap();
        fs::write(
            holder_file(&s, "ABC-1"),
            r#"{"pid":999999,"host":"gone-host","startedAt":"2026-01-01T00:00:00Z"}"#,
        )
        .unwrap();
        let Acquired::Held(lock) = acquire(&s, "ABC-1").unwrap() else {
            panic!()
        };
        let note = lock.reclaim_note().unwrap();
        assert!(
            note.contains("PID 999999") && note.contains("gone-host"),
            "{note}"
        );
    }

    #[test]
    fn a_refused_taker_writes_nothing_new() {
        let s = dir("quiet");
        let Acquired::Held(_held) = acquire(&s, "ABC-1").unwrap() else {
            panic!()
        };
        let before: Vec<_> = fs::read_dir(locks_dir(&s))
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert!(matches!(acquire(&s, "ABC-1").unwrap(), Acquired::Busy(_)));
        let after: Vec<_> = fs::read_dir(locks_dir(&s))
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(before.len(), after.len());
    }
}
