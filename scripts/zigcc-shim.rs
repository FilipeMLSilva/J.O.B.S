use std::env;
use std::process::{exit, Command};

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let status = Command::new("cargo-zigbuild.exe")
        .arg("zig")
        .arg("cc")
        .arg("--")
        .arg("-g")
        .arg("-fno-sanitize=all")
        .arg("-target")
        .arg("aarch64-macos-none")
        .args(&args)
        .status()
        .expect("failed to spawn cargo-zigbuild.exe (is it installed and on PATH?)");
    exit(status.code().unwrap_or(1));
}
