//! `retry_io`: a storage write that is refused for a moment is repeated a bounded number of times, and only for the kinds
//! of error that are transient. On Windows an antivirus scan or an indexer holds a file open for a few milliseconds and the
//! write fails with "Acesso negado" (os error 5) or a sharing violation (32, 33); the same write a moment later works.
//!

use std::io;
use std::thread::sleep;
use std::time::Duration;

use crate::notes::{note, Note};
use crate::tunables::tunable;

/// Is this error one that a repeat can fix? (A full disk, a missing folder and a read-only file are not.)
pub fn is_transient_io(e: &io::Error) -> bool {
    if matches!(
        e.kind(),
        io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
    ) {
        return true;
    }
    match e.raw_os_error() {
        // Windows: 5 access denied, 32 sharing violation, 33 lock violation. Unix: 16 EBUSY, 26 ETXTBSY, 11 EAGAIN.
        Some(5) | Some(32) | Some(33) => cfg!(windows),
        Some(16) | Some(26) | Some(11) => cfg!(unix),
        _ => false,
    }
}

/// the file is held by another program: a sharing or lock violation (Windows 32, 33), a busy file or text file (Unix EBUSY 16,
/// ETXTBSY 26). On macOS and Linux a busy file was told to check the free space; the next step is to close what holds it, as on Windows.
fn is_held_open(e: &io::Error) -> bool {
    match e.raw_os_error() {
        Some(32) | Some(33) => cfg!(windows),
        Some(16) | Some(26) => cfg!(unix),
        _ => false,
    }
}

fn next_step(e: &io::Error) -> &'static str {
    match e.raw_os_error() {
        Some(112) | Some(28) => "Free some disk space and try again.",
        _ if e.kind() == io::ErrorKind::PermissionDenied || is_held_open(e) => "Close anything that has the J.O.B.S storage folder open (an editor, a backup or antivirus scan) and try again; check the folder is not read-only.",
        _ if e.kind() == io::ErrorKind::NotFound => "The storage folder or its parent is missing; check the folder exists and the drive is connected.",
        _ => "Check the J.O.B.S storage folder is writable and the drive has free space, then try again.",
    }
}

/// Run `op` (a write, a rename, an append); repeat it on a transient error. `what` is a short store name for the report
/// (`pending decisions`), never a path.
pub fn retry_io<T>(what: &str, mut op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let attempts = tunable("retry.storage.attempts").max(1) as u32;
    let base = tunable("retry.storage.baseMs").max(1);
    let mut tries = 0u32;
    loop {
        tries += 1;
        match op() {
            Ok(v) => {
                if tries > 1 {
                    note(Note {
                        kind: "storage_write_retry",
                        outcome: "recovered",
                        attempts: tries,
                        subject: what.to_string(),
                        via: "retry",
                        sample: String::new(),
                    });
                }
                return Ok(v);
            }
            Err(e) if is_transient_io(&e) && tries < attempts => {
                sleep(Duration::from_millis(
                    (base << (tries - 1).min(5)).min(1_000),
                ));
            }
            Err(e) => {
                note(Note {
                    kind: "storage_write_retry",
                    outcome: "gave-up",
                    attempts: tries,
                    subject: what.to_string(),
                    via: if tries > 1 { "retry" } else { "none" },
                    sample: e.to_string(),
                });
                return Err(io::Error::new(
                    e.kind(),
                    format!(
                        "{what} could not be written after {tries} {}: {e}. {}",
                        if tries == 1 { "try" } else { "tries" },
                        next_step(&e)
                    ),
                ));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::drain;
    use std::cell::Cell;
    use std::sync::Mutex;

    // The notes queue is process-global, so tests that read it take turns.
    static LOCK: Mutex<()> = Mutex::new(());

    fn busy() -> io::Error {
        if cfg!(windows) {
            io::Error::from_raw_os_error(5)
        } else {
            io::Error::from_raw_os_error(16)
        }
    }

    #[test]
    fn a_refused_write_is_repeated_and_the_recovery_leaves_a_note() {
        let _g = LOCK.lock().unwrap();
        drain();
        let n = Cell::new(0);
        let out = retry_io("pending decisions", || {
            n.set(n.get() + 1);
            if n.get() < 3 {
                Err(busy())
            } else {
                Ok(7)
            }
        });
        assert_eq!(out.unwrap(), 7);
        assert_eq!(n.get(), 3);
        let notes = drain();
        assert_eq!(notes.len(), 1);
        assert_eq!(
            (
                notes[0].kind,
                notes[0].outcome,
                notes[0].attempts,
                notes[0].subject.as_str()
            ),
            ("storage_write_retry", "recovered", 3, "pending decisions")
        );
    }

    #[test]
    fn it_gives_up_after_the_bounded_tries_and_the_error_names_the_next_step() {
        let _g = LOCK.lock().unwrap();
        drain();
        let n = Cell::new(0);
        let err = retry_io::<()>("mode", || {
            n.set(n.get() + 1);
            Err(busy())
        })
        .unwrap_err();
        assert_eq!(n.get() as u64, tunable("retry.storage.attempts"));
        let text = err.to_string();
        assert!(
            text.contains("mode could not be written after 4 tries"),
            "{text}"
        );
        assert!(
            text.contains("Close anything that has the J.O.B.S storage folder open"),
            "{text}"
        );
        let notes = drain();
        assert_eq!((notes[0].outcome, notes[0].attempts), ("gave-up", 4));
    }

    #[test]
    fn an_error_that_a_repeat_cannot_fix_is_not_repeated() {
        let _g = LOCK.lock().unwrap();
        drain();
        let n = Cell::new(0);
        let err = retry_io::<()>("trace", || {
            n.set(n.get() + 1);
            Err(io::Error::new(io::ErrorKind::NotFound, "no such folder"))
        })
        .unwrap_err();
        assert_eq!(n.get(), 1);
        assert!(err
            .to_string()
            .contains("storage folder or its parent is missing"));
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        drain();
    }

    #[test]
    fn a_first_time_success_leaves_nothing() {
        let _g = LOCK.lock().unwrap();
        drain();
        assert_eq!(retry_io("x", || Ok::<_, io::Error>(1)).unwrap(), 1);
        assert!(drain().is_empty());
    }
}
