// Smoke-test only: a fake GitHub CLI, signed in as smoke-user. Built with rustc into a throwaway folder.
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version") => println!("gh version 9.9.9 (smoke)"),
        Some("auth") => {
            println!("github.com");
            println!("  \u{2713} Logged in to github.com account smoke-user (keyring)");
            println!("  - Active account: true");
        }
        Some("repo") => println!("smoke/repo"),
        _ => {}
    }
}
