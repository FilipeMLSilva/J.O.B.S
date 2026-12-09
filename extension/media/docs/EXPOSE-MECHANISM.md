# Expose Mechanism (optional)

Expose Mechanism is a **test environment** for people who want to experiment with and tune J.O.B.S, document what
they find and help implement it for everyone. If you prefer the contained version, skip this step: nothing is
exposed unless you press the button.

- J.O.B.S will run from the exposed files (`~/.copilot/jobs/`) from then on, at your own risk.
- **It cannot be undone from inside J.O.B.S. The only way back is to uninstall and reinstall J.O.B.S.**
- It may break setup work you have in progress.
- Updates back up your edits, then replace the shipped files.
- The J.O.B.S source (Rust and TypeScript) is exposed too, in `~/.copilot/jobs/source/`, so you can make quick fixes and diffs. The safety rules are compiled code and hold only for the build that shipped: a build you rebuild from edited source is marked "locally built from edited source". **Reinstalling the shipped VSIX is the way back.**

A warning dialog asks first, and only **I understand — expose the mechanism** goes ahead. While it is on,
"Exposed mechanism: test environment" is shown in the sidebar and on the Settings page. **J.O.B.S: Mechanism view**
shows the pipeline stages, each role with its prompt file, model and edited/default state, and your repos, read from
the exposed files (or the built-in definitions, read-only, when it is off).

While live mode is on (`jobs.expose.live`, the default) the exposed source IS the running J.O.B.S: a Rust edit rebuilds and restarts the sidecar, a TypeScript edit is bundled and loaded after one Reload Window, and the status bar says "LIVE: running from exposed source". It executes the code you edit, and the compiled safety rules hold only as far as your edit keeps them. **J.O.B.S: Diff my source edits** makes an improvement patch package (diff, base version and SHA-256, what/why note, local results, sanitisation) for the maintainers and the lab; **J.O.B.S: Rebuild from exposed source** builds, packages and (after you say so) installs a local build. Both need nothing but the exposed folder and, for the rebuild, `cargo` and `node`/`npm`.
