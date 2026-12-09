/// Jira-style ticket keys (`ABC-123`) in `text`, in order of appearance,
/// without duplicates. A key is 2-20 characters of A-Z, 0-9 or `_` starting
/// with a letter, a hyphen, then 1-9 digits, and must not be glued to other
/// letters or digits on either side (`xABC-1` and `ABC-1x` are not keys).
pub fn keys_in(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let boundary_before =
            i == 0 || !bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_';
        if boundary_before && bytes[i].is_ascii_uppercase() {
            let mut j = i;
            while j < bytes.len()
                && (bytes[j].is_ascii_uppercase() || bytes[j].is_ascii_digit() || bytes[j] == b'_')
            {
                j += 1;
            }
            let project_len = j - i;
            if (2..=20).contains(&project_len) && j < bytes.len() && bytes[j] == b'-' {
                let mut k = j + 1;
                while k < bytes.len() && bytes[k].is_ascii_digit() {
                    k += 1;
                }
                let digits = k - (j + 1);
                let boundary_after =
                    k >= bytes.len() || !bytes[k].is_ascii_alphanumeric() && bytes[k] != b'_';
                if (1..=9).contains(&digits) && boundary_after {
                    let key = text[i..k].to_string();
                    if !out.contains(&key) {
                        out.push(key);
                    }
                    i = k;
                    continue;
                }
            }
            i = j.max(i + 1);
            continue;
        }
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_keys_in_branches_and_messages() {
        assert_eq!(keys_in("jobs/ABC-123-fix-login"), vec!["ABC-123"]);
        assert_eq!(
            keys_in("ABC-1: fix, see DEF-22 and ABC-1"),
            vec!["ABC-1", "DEF-22"]
        );
        assert_eq!(keys_in("[TASK-0000] title"), vec!["TASK-0000"]);
    }

    #[test]
    fn ignores_things_that_only_look_like_keys() {
        assert!(keys_in("abc-123").is_empty());
        assert!(keys_in("xABC-1").is_empty());
        assert!(keys_in("ABC-1x").is_empty());
        assert!(keys_in("A-1").is_empty());
        assert!(keys_in("ABC-").is_empty());
        assert!(keys_in("").is_empty());
    }
}
