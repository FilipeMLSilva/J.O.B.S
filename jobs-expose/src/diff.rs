//! A small line diff (longest common subsequence) for MY-EDITS.md and the
//! "Export my edits for source" report. Lines only; no external crate.

/// Unified-style diff of `old` -> `new` with 2 lines of context, or an empty
/// string when they are equal.
pub fn unified(old: &str, new: &str, old_label: &str, new_label: &str) -> String {
    if old == new {
        return String::new();
    }
    let a: Vec<&str> = old.lines().collect();
    let b: Vec<&str> = new.lines().collect();
    let ops = edit_script(&a, &b);
    let mut out = format!("--- {old_label}\n+++ {new_label}\n");
    const CTX: usize = 2;
    let keep: Vec<bool> = {
        let mut k = vec![false; ops.len()];
        for (i, op) in ops.iter().enumerate() {
            if op.0 != ' ' {
                for slot in k
                    .iter_mut()
                    .take((i + CTX + 1).min(ops.len()))
                    .skip(i.saturating_sub(CTX))
                {
                    *slot = true;
                }
            }
        }
        k
    };
    let mut gap = false;
    for (i, (c, line)) in ops.iter().enumerate() {
        if keep[i] {
            if gap {
                out.push_str("@@\n");
                gap = false;
            }
            out.push(*c);
            out.push_str(line);
            out.push('\n');
        } else {
            gap = true;
        }
    }
    out
}

/// Marks a final line that has no trailing newline, so a change of only that is still a change.
const NO_EOL: char = '\u{1}';

fn split_lines(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut v: Vec<String> = text.split('\n').map(str::to_string).collect();
    if text.ends_with('\n') {
        v.pop();
    } else if let Some(last) = v.last_mut() {
        last.push(NO_EOL);
    }
    v
}

fn emit_line(out: &mut String, tag: char, line: &str) {
    out.push(tag);
    match line.strip_suffix(NO_EOL) {
        Some(body) => {
            out.push_str(body);
            out.push_str("\n\\ No newline at end of file\n");
        }
        None => {
            out.push_str(line);
            out.push('\n');
        }
    }
}

/// A patch for one file that `git apply` and `patch -p1` accept: `old` -> `new`, where `None`
/// means the file does not exist on that side (an added or a deleted file). Empty when equal.
/// Lines keep their `\r`, so a CRLF file round-trips. Three lines of context and real
/// `@@ -a,b +c,d @@` hunk headers; the common head and tail are trimmed first so a small edit
/// in a large file stays cheap.
pub fn git_patch(path: &str, old: Option<&str>, new: Option<&str>) -> String {
    if old == new {
        return String::new();
    }
    let a_lines = split_lines(old.unwrap_or(""));
    let b_lines = split_lines(new.unwrap_or(""));
    let mut out = format!("diff --git a/{path} b/{path}\n");
    match (old, new) {
        (None, _) => {
            out.push_str("new file mode 100644\n--- /dev/null\n");
            out.push_str(&format!("+++ b/{path}\n"));
        }
        (_, None) => {
            out.push_str("deleted file mode 100644\n");
            out.push_str(&format!("--- a/{path}\n+++ /dev/null\n"));
        }
        _ => out.push_str(&format!("--- a/{path}\n+++ b/{path}\n")),
    }
    // Compare lines WITHOUT their line endings: a file re-saved with LF (or CRLF) is not an edit. A line that is
    // really added is written with the old file's own ending, so the patch applies and a CRLF file stays CRLF.
    let crlf = old.is_some_and(prefers_crlf);
    let a_keys: Vec<String> = a_lines.iter().map(|l| eol_key(l)).collect();
    let b_keys: Vec<String> = b_lines.iter().map(|l| eol_key(l)).collect();
    let a: Vec<&str> = a_keys.iter().map(String::as_str).collect();
    let b: Vec<&str> = b_keys.iter().map(String::as_str).collect();
    let head = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let tail = a[head..]
        .iter()
        .rev()
        .zip(b[head..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let mut keyed: Vec<(char, &str)> = a[..head].iter().map(|l| (' ', *l)).collect();
    keyed.extend(edit_script(
        &a[head..a.len() - tail],
        &b[head..b.len() - tail],
    ));
    keyed.extend(a[a.len() - tail..].iter().map(|l| (' ', *l)));
    if old.is_some() && new.is_some() && keyed.iter().all(|(c, _)| *c == ' ') {
        return String::new();
    }
    // Back to real lines: kept and removed lines are the old file's, added lines the new file's in the old style.
    let (mut ai, mut bi) = (0usize, 0usize);
    let mut texts: Vec<String> = Vec::with_capacity(keyed.len());
    for (c, _) in &keyed {
        match c {
            '-' | ' ' => {
                texts.push(a_lines[ai].clone());
                ai += 1;
                if *c == ' ' {
                    bi += 1;
                }
            }
            _ => {
                texts.push(match old {
                    Some(_) => with_eol_style(&b_lines[bi], crlf),
                    None => b_lines[bi].clone(),
                });
                bi += 1;
            }
        }
    }
    let ops: Vec<(char, &str)> = keyed
        .iter()
        .zip(&texts)
        .map(|((c, _), t)| (*c, t.as_str()))
        .collect();

    const CTX: usize = 3;
    // Line positions (0-based, before each op) on both sides.
    let mut pos = Vec::with_capacity(ops.len());
    let (mut ai, mut bi) = (0usize, 0usize);
    for (c, _) in &ops {
        pos.push((ai, bi));
        if *c != '+' {
            ai += 1;
        }
        if *c != '-' {
            bi += 1;
        }
    }
    let changes: Vec<usize> = ops
        .iter()
        .enumerate()
        .filter(|(_, (c, _))| *c != ' ')
        .map(|(i, _)| i)
        .collect();
    let mut k = 0;
    while k < changes.len() {
        let mut end = k;
        while end + 1 < changes.len() && changes[end + 1] - changes[end] <= 2 * CTX + 1 {
            end += 1;
        }
        let from = changes[k].saturating_sub(CTX);
        let to = (changes[end] + CTX + 1).min(ops.len());
        let a_len = ops[from..to].iter().filter(|(c, _)| *c != '+').count();
        let b_len = ops[from..to].iter().filter(|(c, _)| *c != '-').count();
        let (a0, b0) = pos[from];
        let start = |n: usize, len: usize| if len == 0 { n } else { n + 1 };
        out.push_str(&format!(
            "@@ -{},{a_len} +{},{b_len} @@\n",
            start(a0, a_len),
            start(b0, b_len)
        ));
        for (c, l) in &ops[from..to] {
            emit_line(&mut out, *c, l);
        }
        k = end + 1;
    }
    out
}

/// A line without its CR (and keeping the no-final-newline mark), the form lines are compared in.
fn eol_key(line: &str) -> String {
    let (body, mark) = match line.strip_suffix(NO_EOL) {
        Some(b) => (b, true),
        None => (line, false),
    };
    let mut key = body.strip_suffix('\r').unwrap_or(body).to_string();
    if mark {
        key.push(NO_EOL);
    }
    key
}

/// The same line ended the way the file around it is ended.
fn with_eol_style(line: &str, crlf: bool) -> String {
    let key = eol_key(line);
    if !crlf {
        return key;
    }
    match key.strip_suffix(NO_EOL) {
        Some(body) => format!("{body}\r{NO_EOL}"),
        None => format!("{key}\r"),
    }
}

/// Does this text end most of its lines with CRLF?
fn prefers_crlf(text: &str) -> bool {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count() - crlf;
    crlf > lf
}

fn edit_script<'a>(a: &[&'a str], b: &[&'a str]) -> Vec<(char, &'a str)> {
    let (n, m) = (a.len(), b.len());
    let mut lcs = vec![vec![0u32; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            lcs[i][j] = if a[i] == b[j] {
                lcs[i + 1][j + 1] + 1
            } else {
                lcs[i + 1][j].max(lcs[i][j + 1])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    let mut ops = Vec::new();
    while i < n && j < m {
        if a[i] == b[j] {
            ops.push((' ', a[i]));
            i += 1;
            j += 1;
        } else if lcs[i + 1][j] >= lcs[i][j + 1] {
            ops.push(('-', a[i]));
            i += 1;
        } else {
            ops.push(('+', b[j]));
            j += 1;
        }
    }
    while i < n {
        ops.push(('-', a[i]));
        i += 1;
    }
    while j < m {
        ops.push(('+', b[j]));
        j += 1;
    }
    ops
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn equal_text_has_no_diff_and_a_change_shows_both_sides() {
        assert_eq!(unified("a\nb", "a\nb", "x", "y"), "");
        let d = unified("a\nb\nc", "a\nB\nc", "old", "new");
        assert!(d.contains("-b\n") && d.contains("+B\n") && d.contains(" a\n"));
    }
}
