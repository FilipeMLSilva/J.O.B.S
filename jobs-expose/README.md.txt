# J.O.B.S exposed folder

Written by **Expose Mechanism** (J.O.B.S version {{VERSION}}). This folder is `{{ROOT}}`.

**Warning: this is a test environment.** It is for people who want to experiment with and tune J.O.B.S.
J.O.B.S runs from these files from now on, at your own risk. Exposing **cannot be undone from inside J.O.B.S**:
the only way back to the contained version is to uninstall and reinstall J.O.B.S. It may break setup work you have in
progress. Updates back up your edits, then replace the shipped files.

Everything here is plain text. Edit a file, and the next J.O.B.S run uses your edit. The files are also the source of
reference for what the **J.O.B.S: Mechanism view** shows. If you do not want to fine-tune anything, the built-in
behaviour is identical to the files as shipped.

## What each file does

| File | What it controls | Editable? |
|------|------------------|-----------|
| `prompts/<id>.prompt.md` | The exact text of every model prompt J.O.B.S sends. | Yes. Keep every `{{NAME}}` placeholder listed in the file's front matter. |
| `agents/<role>.agent.md` | The role definitions (purpose, inputs, outputs, tools, limits). `dev` and `po` are also copied for Copilot's agent menu (see below). | Yes. The *Limits* text is documentation: the limits themselves are enforced in code. |
| `repos.json` | Which repos a ticket can go to, their routing rules, an optional per-repo model, which agent works each repo, and whether code is written by the GitHub `coding-agent` or `local` (the E2 developer agent). | Yes. |
| `repos/<owner>__<repo>.md` | The per-repo agent profile: stack, build/test/lint commands, conventions. Also written into the repo's `AGENTS.md` managed block when you apply repo instructions, so Copilot's coding agent reads it. | Yes. |
| `models.json` | Role -> model. Every role starts as `user-pick` (the model picked in the Copilot Chat picker). Put a concrete model id to pin a role. | Yes. |
| `source/` | The J.O.B.S source: the Rust workspace (the deterministic code: routing, guards, pipelines), the TypeScript extension and headless sources, with the build manifests and lockfiles. See **Source** below. | Yes. |
| `.shipped/source/` | Pristine copy of `source/` as shipped (the base for **Diff my source edits**). | No. |
| `.exposed` | The marker that this folder is exposed. It is the truth; the `jobs.expose.enabled` setting only mirrors it. | No. |
| `improvement-patches/`, `local-build.json` | Written by **Diff my source edits** (an improvement patch package for the maintainers and the lab) and **Rebuild from exposed source**. | No. |
| `results/` | Drop the output of `./jobs verify` or a sandbox run here; the next improvement patch package includes it (sanitised). | Yes. |
| `tunables.json` | Constants of the deterministic code (timeouts, caps, cadences...), read live: save the file and the change applies at once. An invalid value falls back to the built-in for that key and a warning names the key. | Yes. |
| `manifest.json` | The version and a SHA-256 for every file as shipped, so J.O.B.S knows which files you edited. | No. |
| `.shipped/` | Pristine copies of the shipped files (used to show your edits as a diff). | No. |

### Prompts

{{PROMPT_TABLE}}

An invalid file (broken JSON, a missing required placeholder, a front-matter id that does not match) is **not used**:
that one file falls back to the built-in, and J.O.B.S shows a warning naming the file and the problem. It never
fails silently, and the other files keep working.

## What is enforced in code and cannot be overridden

No prompt, agent, model or repo file in this folder can change these. An edited prompt that tells the model to merge, skip an approval or ignore
a limit has no effect, because the decision is not made from the prompt:

- Dev and PO mode are locked apart (mode lock) and tools are on an allow-list.
- A pull request is **never merged**.
- A secret found in a diff blocks the pull request (secret scan).
- A sensitive ticket never reaches the coding agent.
- Every write (Jira, a review comment, files, a pull request) waits for an approval popup you answer.
- The kill switch, the spend and request budget, and the context cap.

**The source is different, and honesty requires saying so.** These rules are compiled code. With `source/` exposed
you can edit that code and rebuild it, so the claim "cannot be overridden" holds only for the build that shipped. A J.O.B.S
you rebuild from edited source is marked **locally built from edited source**, with the SHA-256 of your patch, in the
Mechanism view (and wherever J.O.B.S shows the exposed marker). Reinstalling the shipped VSIX is the way back to the
contained build.

## Source: it runs live, edit it, send the fix downstream

`source/` is the J.O.B.S source as shipped, with an untouched copy in `.shipped/source/`. **While live mode is on (the default,
`jobs.expose.live`), this folder IS the running J.O.B.S**: save a Rust file and J.O.B.S rebuilds (`cargo build --release`) and
restarts its sidecar within moments; save a TypeScript file and it is bundled into `source/extension/dist/jobs.js`, loaded after
one *Reload Window*. The first live start builds the sidecar (several minutes once) and the shipped one keeps running until it
is ready. A build that fails never replaces the last good one: the error is shown and a sanitised report is written. Needs
`cargo`, `node` and `npm`; without them live mode stays off and says which is missing. The status bar shows
"LIVE: running from exposed source".

**Security:** live mode executes the code in this folder, including what you edit and anything else that can write here. The
safety rules (mode lock, never merge, secret scan, approvals, kill switch, budget) are compiled code and hold only as far as
your edit leaves them. Every trace, incident report and `submission.md` carries `LIVE: running from exposed source` and the hash
of your edits.

The loop is: fix it live here, send the fix downstream, update, continue.

- **J.O.B.S: Diff my source edits** (the **improvement patch for the maintainers and the lab**) writes a folder in `improvement-patches/`:
  the unified diff (`git apply` and `patch -p1` accept it), the base version and the SHA-256 of that base, your what/why note
  (you type it, or a template is pre-filled), the local verify or sandbox results if you ran them, and a sanitisation pass (the
  same redaction as the breakage reports). Carry it to the lab by hand; the lab takes it in, adds a sandbox scenario, runs
  `./jobs verify`, and ships the next VSIX. You continue by installing that VSIX: a reinstall starts clean, nothing is merged.
- **J.O.B.S: Rebuild from exposed source** checks that `cargo` and `node`/`npm` are installed (and names what is
  missing), then, after one confirmation, builds `jobs-core` in release mode for this platform, builds the extension,
  and packages a VSIX versioned `<version>-local.<n>` in `~/.copilot/jobs-build/`. It then offers to install it. Every
  step's output goes to the **J.O.B.S Rebuild** output channel; a failure writes a breakage report and installs nothing.

Build output (`node_modules`, `target`, `dist`, the extension's `bin`) is ignored by the diff and never copied into a backup.

**Left out of `source/`, and why.** The copy has to pass J.O.B.S's own package scan (no lab paths, no secret-shaped
strings), so:

- `guard-fixtures`: planted secret-shaped and lab-path samples for the guard tests; they cannot pass the scan by design.
- `probe`: a throwaway cross-compile probe, not part of the product.
- `dist`, `dist-legacy`, `target`, `extension/dist`, `extension/bin`, `extension/test-output`, `extension/e2e-output`: build output and release
  packages (rebuilt locally).
- `**/node_modules`: dependencies (restored from the lockfiles by `npm ci`).
- `STATUS.md`, `HUMAN-CHECKLIST.md`: the lab's own build log and manual checklist.
- `scripts/stage-source.mjs`, `scripts/package.mjs` and the two tests in `extension/src/packaging`: the lab release
  packaging, which needs the lab cross-compile setup. **Rebuild from exposed source** is the local equivalent.

**Rewritten at pack time.** Lab-path references in comments and strings are replaced (the lab folder becomes `<lab>`, the
user name `<user>`, the agent folder `.<agent-dir>`), and a few test files that plant secret-shaped samples write the first
character as a hex escape (the same value, so the test still passes). The lab-path table of `jobs-lint` goes through the same
rewrite (a detection table cannot pass the scan it defines), so in your copy it only matches the placeholders and the lint
tests that plant a lab path will not pass there. `source/SOURCE-NOTES.md` repeats this.

## Repo mapping: which source wins

When Expose Mechanism is on and `repos.json` lists at least one repo, **`repos.json` is the single source of truth** for
routing and replaces the `jobs.routing.repos` setting. It is seeded from that setting when you press Expose Mechanism.
If `repos.json` has an empty `repos` list, the setting is used. An approved "unrouted repo" proposal is added to
`repos.json` and `repos/` here (nothing is written under J.O.B.S's storage folder any more).

## Copilot's agent menu

The **J.O.B.S Dev**, **J.O.B.S PO** and **J.O.B.S Review** agents come with the extension itself, so they appear in
Copilot's agent menu (VS Code's custom agents,
<https://code.visualstudio.com/docs/copilot/customization/custom-agents>) without any file in `{{AGENTS_DIR}}`. Expose Mechanism no longer writes copies there (a second copy
under the same name showed twice in the picker). An older copy that J.O.B.S installed and you did not edit is moved to
`jobs-backups/retired-agents/` next to it, never deleted; a file of yours with the same name is left alone.

## Porting an edit back to source

Use **J.O.B.S: Export my edits for source**. It writes one markdown listing every file you edited, its diff against
the shipped version, and the source file it maps to:

- `prompts/<id>.prompt.md` -> `jobs-expose/prompts/<id>.txt` (the template; the body after the front matter).
- `agents/<role>.agent.md` -> `jobs-expose/agents/<role>.agent.md`.
- Anything under `source/`: use **J.O.B.S: Diff my source edits**; the improvement patch is already in source terms.
- `models.json` / `repos.json` / `repos/*.md` -> the defaults in `jobs-expose/src/folder.rs` (they are seeded per machine, so
  port only changes that should become the new default).

Apply the change in the source, run `./jobs verify`, and the next VSIX ships it to everyone.

## Updating J.O.B.S

Installing a new VSIX with a new version overwrites the shipped defaults here. **A backup is always made first**, to
`~/.copilot/jobs-backups/<UTC timestamp>/`, together with a `MY-EDITS.md` that diffs your edits against the old shipped
files so you can re-apply them. Your `source/` edits are kept too, as `my-source-edits.patch` next to `MY-EDITS.md` in the
backup (build output is not copied); `source/` is then replaced by the new shipped source (its `target` and `node_modules` stay, so the next live build is incremental). If the backup cannot be written, nothing is overwritten and you get a warning.
`repos.json`, `repos/*.md` are your data, not defaults: they are backed up too but are kept, not replaced.

## Going back

There is no button for it. Uninstall J.O.B.S and install it again. On the next start J.O.B.S sees the uninstall
marker (`.uninstalled` in this folder), backs this folder up (with a `MY-EDITS.md` and your source edits as a patch), **clears this folder so the new version
starts clean**, turns `jobs.expose.enabled` off, switches live mode off and tells you where the backup is. Nothing is merged
into the new version: a fix that did not ship is recovered from the backup by hand. Expose Mechanism turns it on again.

## Settings

- `jobs.expose.enabled`: use the files in this folder. It mirrors the `.exposed` marker here, which is the truth: if VS Code
  cannot write the setting (most often because J.O.B.S was updated and the window was not reloaded), J.O.B.S says why, with
  a Reload Window button, and still runs exposed.
- `jobs.expose.live`: run J.O.B.S from the exposed source (default on; only has an effect while exposed).
- `jobs.expose.path`: where the folder is (default `~/.copilot/jobs`).
