// Scratch-dir cleanup for tests. Pulled in with `include!` (one copy per crate, kept byte-identical).
// Every directory a test registers here is removed when the test process exits, pass or fail, so
// temp dirs never pile up. Use: `let d = scratch_register(dir);` right after building the path.
#[allow(dead_code)]
mod scratch_cleanup {
    use std::path::PathBuf;
    use std::sync::{Mutex, Once};

    static DIRS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
    static HOOK: Once = Once::new();

    extern "C" {
        fn atexit(cb: extern "C" fn()) -> i32;
    }

    extern "C" fn sweep() {
        let dirs = match DIRS.lock() {
            Ok(mut g) => std::mem::take(&mut *g),
            Err(p) => std::mem::take(&mut *p.into_inner()),
        };
        for d in dirs {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    pub fn register(dir: PathBuf) -> PathBuf {
        HOOK.call_once(|| {
            // SAFETY: `sweep` is a plain `extern "C" fn()`; atexit only stores the pointer.
            unsafe {
                atexit(sweep);
            }
        });
        let mut g = DIRS.lock().unwrap_or_else(|p| p.into_inner());
        g.push(dir.clone());
        dir
    }
}
#[allow(dead_code)]
fn scratch_register(dir: std::path::PathBuf) -> std::path::PathBuf {
    scratch_cleanup::register(dir)
}
