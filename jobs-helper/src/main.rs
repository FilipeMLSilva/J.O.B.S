//! 2.6.0: four small things Windows gives only to a program, for the flows that run with VS Code closed:
//!   jobs-helper secret get|set|remove <key>     a token in the person's own Credential Manager (`set` reads it from stdin)
//!   jobs-helper notify                          a notice of the system (stdin: the title on the first line, then the text)
//!   jobs-helper start <code> <script> <folder>  starts the background process at sign-in, as plain Node, with no window
//!   jobs-helper signin on <code> <script> <folder> | signin off    whether Windows runs that start when the person signs in
//! No console window of its own, no network, no files, and a value is never on a command line. macOS and Linux have tools for these.
#![cfg_attr(windows, windows_subsystem = "windows")]

use std::io::{Read, Write};
use std::process::ExitCode;

const SERVICE: &str = "J.O.B.S";

fn stdin_text() -> String {
    let mut s = String::new();
    // more than any token or notice: the rest is not read
    let _ = std::io::stdin().take(16 * 1024).read_to_string(&mut s);
    s
}

/// The name of an entry. Only the keys of J.O.B.S: letters, digits and a few signs, so nothing else can be asked for.
fn target(key: &str) -> Option<String> {
    let ok = key.starts_with("jobs.") && key.len() <= 200 && key.bytes().all(|b| b.is_ascii_alphanumeric() || b".-_@:".contains(&b));
    ok.then(|| format!("{SERVICE}:{key}"))
}

fn run(args: &[String]) -> Option<()> {
    let a: Vec<&str> = args.iter().map(String::as_str).collect();
    match a.as_slice() {
        ["secret", "get", key] => {
            let v = os::secret_get(&target(key)?)?;
            std::io::stdout().write_all(&v).ok()
        }
        ["secret", "set", key] => os::secret_set(&target(key)?, stdin_text().trim_end_matches(['\r', '\n']).as_bytes()),
        ["secret", "remove", key] => os::secret_remove(&target(key)?),
        ["notify"] => {
            let s = stdin_text();
            let (title, text) = s.split_once('\n')?;
            os::notify(title.trim(), text.trim())
        }
        ["start", code, script, folder] => os::start(code, script, folder),
        ["signin", "on", code, script, folder] => os::signin(Some([code, script, folder])),
        ["signin", "off"] => os::signin(None),
        _ => None,
    }
}

/// The line Windows runs at sign-in: this program, each part in quotes. A path with a quote in it does not exist on Windows.
#[cfg_attr(not(windows), allow(dead_code))]
fn signin_line(me: &str, parts: [&str; 3]) -> Option<String> {
    let [code, script, folder] = parts;
    if [me, code, script, folder].iter().any(|p| p.is_empty() || p.contains('"')) {
        return None;
    }
    Some(format!("\"{me}\" start \"{code}\" \"{script}\" \"{}\"", folder.trim_end_matches('\\')))
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if run(&args).is_some() {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

#[cfg(not(windows))]
mod os {
    pub fn secret_get(_: &str) -> Option<Vec<u8>> {
        None
    }
    pub fn secret_set(_: &str, _: &[u8]) -> Option<()> {
        None
    }
    pub fn secret_remove(_: &str) -> Option<()> {
        None
    }
    pub fn notify(_: &str, _: &str) -> Option<()> {
        None
    }
    pub fn start(_: &str, _: &str, _: &str) -> Option<()> {
        None
    }
    pub fn signin(_: Option<[&str; 3]>) -> Option<()> {
        None
    }
}

#[cfg(windows)]
mod os {
    use std::ffi::c_void;
    use std::os::windows::process::CommandExt;
    use std::path::Path;
    use std::ptr::{null, null_mut};

    const GENERIC: u32 = 1;
    /// Kept on this PC, for this person: it does not roam.
    const LOCAL_MACHINE: u32 = 2;
    /// What Credential Manager takes for one entry.
    const BLOB_MAX: usize = 2560;

    #[repr(C)]
    struct Credential {
        flags: u32,
        kind: u32,
        target: *mut u16,
        comment: *mut u16,
        written: [u32; 2],
        size: u32,
        blob: *mut u8,
        persist: u32,
        attributes: u32,
        attribute: *mut c_void,
        alias: *mut u16,
        user: *mut u16,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn CredReadW(target: *const u16, kind: u32, flags: u32, out: *mut *mut Credential) -> i32;
        fn CredWriteW(c: *const Credential, flags: u32) -> i32;
        fn CredDeleteW(target: *const u16, kind: u32, flags: u32) -> i32;
        fn CredFree(p: *mut c_void);
        fn RegSetKeyValueW(key: isize, sub: *const u16, name: *const u16, kind: u32, data: *const c_void, bytes: u32) -> i32;
        fn RegDeleteKeyValueW(key: isize, sub: *const u16, name: *const u16) -> i32;
    }

    #[repr(C)]
    struct NotifyIcon {
        size: u32,
        window: *mut c_void,
        id: u32,
        flags: u32,
        callback: u32,
        icon: *mut c_void,
        tip: [u16; 128],
        state: u32,
        state_mask: u32,
        info: [u16; 256],
        version: u32,
        info_title: [u16; 64],
        info_flags: u32,
        guid: [u32; 4],
        balloon_icon: *mut c_void,
    }

    #[repr(C)]
    struct Msg {
        window: *mut c_void,
        message: u32,
        w: usize,
        l: isize,
        time: u32,
        x: i32,
        y: i32,
        private: u32,
    }

    #[link(name = "user32")]
    extern "system" {
        #[allow(clippy::too_many_arguments)]
        fn CreateWindowExW(ex: u32, class: *const u16, name: *const u16, style: u32, x: i32, y: i32, w: i32, h: i32, parent: *mut c_void, menu: *mut c_void, inst: *mut c_void, p: *mut c_void) -> *mut c_void;
        fn DestroyWindow(w: *mut c_void) -> i32;
        fn LoadIconW(inst: *mut c_void, name: *const u16) -> *mut c_void;
        fn PeekMessageW(m: *mut Msg, w: *mut c_void, lo: u32, hi: u32, remove: u32) -> i32;
        fn DispatchMessageW(m: *const Msg) -> isize;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn Shell_NotifyIconW(what: u32, n: *const NotifyIcon) -> i32;
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// As much of `s` as fits, always with its closing zero, never half a character.
    fn fill(into: &mut [u16], s: &str) {
        let mut at = 0;
        for c in s.chars() {
            let mut b = [0u16; 2];
            let u = c.encode_utf16(&mut b);
            if at + u.len() >= into.len() {
                break;
            }
            into[at..at + u.len()].copy_from_slice(u);
            at += u.len();
        }
    }

    pub fn secret_get(target: &str) -> Option<Vec<u8>> {
        let t = wide(target);
        let mut out: *mut Credential = null_mut();
        // SAFETY: `t` is zero-ended and lives through the call; on success `out` is one entry of the system, read before it is given back.
        unsafe {
            if CredReadW(t.as_ptr(), GENERIC, 0, &mut out) == 0 || out.is_null() {
                return None;
            }
            let c = &*out;
            let v = if c.blob.is_null() { Vec::new() } else { std::slice::from_raw_parts(c.blob, c.size as usize).to_vec() };
            CredFree(out.cast());
            (!v.is_empty()).then_some(v)
        }
    }

    pub fn secret_set(target: &str, value: &[u8]) -> Option<()> {
        if value.is_empty() || value.len() > BLOB_MAX {
            return None;
        }
        let mut t = wide(target);
        let mut user = wide(super::SERVICE);
        let mut blob = value.to_vec();
        let c = Credential { flags: 0, kind: GENERIC, target: t.as_mut_ptr(), comment: null_mut(), written: [0; 2], size: blob.len() as u32, blob: blob.as_mut_ptr(), persist: LOCAL_MACHINE, attributes: 0, attribute: null_mut(), alias: null_mut(), user: user.as_mut_ptr() };
        // SAFETY: every pointer of `c` is to a buffer above that lives through the call; the system copies them.
        (unsafe { CredWriteW(&c, 0) } != 0).then_some(())
    }

    pub fn secret_remove(target: &str) -> Option<()> {
        let t = wide(target);
        // SAFETY: `t` is zero-ended and lives through the call.
        (unsafe { CredDeleteW(t.as_ptr(), GENERIC, 0) } != 0).then_some(())
    }

    pub fn notify(title: &str, text: &str) -> Option<()> {
        const INFO_ICON: *const u16 = 32516 as *const u16; // IDI_INFORMATION
        const MESSAGE_ONLY: isize = -3; // HWND_MESSAGE: a window nobody sees
        let class = wide("STATIC");
        // SAFETY: plain calls with zero-ended names; the window is made, used and destroyed here, in this one thread.
        unsafe {
            let w = CreateWindowExW(0, class.as_ptr(), null(), 0, 0, 0, 0, 0, MESSAGE_ONLY as *mut c_void, null_mut(), null_mut(), null_mut());
            if w.is_null() {
                return None;
            }
            let mut n: NotifyIcon = std::mem::zeroed();
            n.size = std::mem::size_of::<NotifyIcon>() as u32;
            n.window = w;
            n.id = 1;
            n.flags = 0x2 | 0x4 | 0x10; // icon, tip, info
            n.icon = LoadIconW(null_mut(), INFO_ICON);
            fill(&mut n.tip, super::SERVICE);
            fill(&mut n.info_title, title);
            fill(&mut n.info, text);
            n.info_flags = 0x1 | 0x10; // information, without a sound
            let shown = Shell_NotifyIconW(0, &n) != 0;
            // the notice lives as long as its icon: long enough to be read, and then nothing stays behind
            let end = std::time::Instant::now() + std::time::Duration::from_secs(if shown { 8 } else { 0 });
            let mut m: Msg = std::mem::zeroed();
            while std::time::Instant::now() < end {
                while PeekMessageW(&mut m, null_mut(), 0, 0, 1) != 0 {
                    DispatchMessageW(&m);
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            Shell_NotifyIconW(2, &n);
            DestroyWindow(w);
            shown.then_some(())
        }
    }

    pub fn start(code: &str, script: &str, folder: &str) -> Option<()> {
        // J.O.B.S or VS Code was removed or moved: nothing to start, and nothing to say
        if ![code, script, folder].iter().all(|p| Path::new(p).is_absolute() && Path::new(p).exists()) {
            return None;
        }
        const NO_WINDOW: u32 = 0x0800_0000;
        const OWN_GROUP: u32 = 0x0000_0200;
        std::process::Command::new(code)
            .args([script, folder])
            .env("ELECTRON_RUN_AS_NODE", "1")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(NO_WINDOW | OWN_GROUP)
            .spawn()
            .ok()
            .map(|_| ())
    }

    /// The entry of this person only (no administrator, nothing for the other accounts of the PC).
    pub fn signin(on: Option<[&str; 3]>) -> Option<()> {
        const CURRENT_USER: isize = 0x8000_0001_u32 as i32 as isize;
        const TEXT: u32 = 1;
        const NOT_THERE: i32 = 2;
        let sub = wide(r"Software\Microsoft\Windows\CurrentVersion\Run");
        let name = wide(super::SERVICE);
        match on {
            Some(parts) => {
                let line = wide(&super::signin_line(std::env::current_exe().ok()?.to_str()?, parts)?);
                // SAFETY: all three texts are zero-ended and live through the call; the size is that of `line` in bytes.
                (unsafe { RegSetKeyValueW(CURRENT_USER, sub.as_ptr(), name.as_ptr(), TEXT, line.as_ptr().cast(), (line.len() * 2) as u32) } == 0).then_some(())
            }
            None => {
                // SAFETY: both texts are zero-ended and live through the call.
                let r = unsafe { RegDeleteKeyValueW(CURRENT_USER, sub.as_ptr(), name.as_ptr()) };
                (r == 0 || r == NOT_THERE).then_some(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{signin_line, target};

    #[test]
    fn the_line_keeps_folders_with_spaces_whole() {
        let l = signin_line(r"\a b\jobs-helper.exe", [r"\Code.exe", r"\x\background.js", r"\data\"]).unwrap();
        assert_eq!(l, r#""\a b\jobs-helper.exe" start "\Code.exe" "\x\background.js" "\data""#);
        assert_eq!(signin_line("a\"b", ["c", "d", "e"]), None);
    }

    #[test]
    fn only_the_keys_of_jobs_have_an_entry() {
        assert_eq!(target("jobs.secret.jira-token@jira.example.test").as_deref(), Some("J.O.B.S:jobs.secret.jira-token@jira.example.test"));
        for bad in ["", "git:https://github.com", "jobs.a b", "jobs.\u{e9}", "other.key"] {
            assert_eq!(target(bad), None, "{bad}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_token_goes_in_comes_back_whole_and_leaves_nothing() {
        let t = target(&format!("jobs.test.{}", std::process::id())).unwrap();
        assert_eq!(super::os::secret_get(&t), None);
        let v = "made-up-värde-1".as_bytes();
        super::os::secret_set(&t, v).unwrap();
        assert_eq!(super::os::secret_get(&t).as_deref(), Some(v));
        super::os::secret_remove(&t).unwrap();
        assert_eq!(super::os::secret_get(&t), None);
        assert!(super::os::secret_set(&t, &[b'a'; 3000]).is_none(), "more than an entry takes is refused, not cut");
    }
}
