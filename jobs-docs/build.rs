//! 2.5.0 F2b (N8): the extension's `languages.json` is the one knowledge of languages. `knowledge.rs` embeds the copy inside this crate
//! (`data/languages.json`), so `cargo package` builds from the crate alone. In the workspace this script refreshes that copy from the
//! extension's file; a test (`knowledge::tests::crate_copy_is_the_extensions`) fails if they ever differ. Outside the workspace the copy is used as it is.

use std::{fs, path::Path};

fn main() {
    let manifest = std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR");
    let source = Path::new(&manifest).join("../extension/src/knowledge/languages.json");
    let copy = Path::new(&manifest).join("data/languages.json");
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed={}", source.display());
    println!("cargo:rerun-if-changed={}", copy.display());
    if let Ok(fresh) = fs::read(&source) {
        if fs::read(&copy).ok().as_deref() != Some(fresh.as_slice()) {
            let _ = fs::write(&copy, fresh);
        }
    }
}
