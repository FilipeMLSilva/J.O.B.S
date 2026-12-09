//! jobs-core: the CLI entry point for the sidecar binary. Milestone A1 gives
//! it just enough shape to parse a command and to host `jobs verify`
//! (fleshed out fully at A1/M3 in the parent brief, and widened at later
//! milestones as the checks it runs grow).

pub mod control;
pub mod incident_classify;
pub mod live_ports;
pub mod mutation;
pub mod pipeline_run;
pub mod recovery;
pub mod ticket_lock;
pub mod verify;
pub mod verify_copy;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    /// Run every check (fmt, clippy, tests, the jobs-lint step, TS
    /// typecheck/build/tests).
    Verify,
    /// Run the JSON-RPC bridge over this process's own stdio — the sidecar
    /// mode the TS extension spawns (the design notes, milestone A2).
    Serve,
    /// Mutation testing over the safety-critical modules (`mutation/`). Slow, so never part of `Verify`.
    Mutation(Vec<String>),
    /// Unrecognised input, carried through so the CLI can report it.
    Unknown(String),
}

/// Parse the process argv (excluding argv[0]) into a `Command`.
///
/// There is deliberately no `guard` command here any more: the build-time
/// guard (no-network lint + package scan) moved to the dev-only `jobs-lint`
/// crate/binary, which is never bundled. `jobs-core` — the binary that IS
/// bundled — no longer hosts it at all, so it can't be statically linked in
/// by accident. See jobs-lint/src/lib.rs and README.md's Guard section.
pub fn parse_command(args: &[String]) -> Command {
    match args.first().map(String::as_str) {
        Some("verify") => Command::Verify,
        Some("serve") => Command::Serve,
        Some("mutation") => Command::Mutation(args[1..].to_vec()),
        Some(other) => Command::Unknown(other.to_string()),
        None => Command::Unknown(String::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_verify() {
        let args = vec!["verify".to_string()];
        assert_eq!(parse_command(&args), Command::Verify);
    }

    #[test]
    fn parses_serve() {
        let args = vec!["serve".to_string()];
        assert_eq!(parse_command(&args), Command::Serve);
    }

    #[test]
    fn parses_mutation_with_its_options() {
        let args = vec!["mutation".to_string(), "--ts".to_string()];
        assert_eq!(
            parse_command(&args),
            Command::Mutation(vec!["--ts".to_string()])
        );
    }

    #[test]
    fn unknown_command_is_carried_through() {
        let args = vec!["bogus".to_string()];
        assert_eq!(parse_command(&args), Command::Unknown("bogus".to_string()));
    }

    #[test]
    fn no_args_is_unknown_empty() {
        assert_eq!(parse_command(&[]), Command::Unknown(String::new()));
    }
}
