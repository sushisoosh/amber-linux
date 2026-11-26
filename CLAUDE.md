# Amber for Windows - project rules

- Everything in the project is English: UI text, logs, docs, comments, commits. The chat
  with Fabi follows his language. Exception: Whisper's German subtitle hallucinations in
  `crates/core/src/text.rs` stay as Whisper hears them.
- Logic that can go wrong without a platform API belongs in `crates/core` (Rust, tested in
  WSL with `cargo test -p amber-core`; libopus inside needs cmake - set `CMAKE` if it is not
  on the PATH); `src-tauri` only holds what needs Windows or Tauri.
- Build and run on Windows through `tools/win.sh` (mirrors to %USERPROFILE%\build\amberpc).
  `tools/screenshot.ps1` captures the settings window (or `-Screen`) for checking by eye.
- Version lives in `package.json` and `Cargo.toml` (`[workspace.package]`) - keep both equal.
- The sibling Android app is `~/projects/amethyst` (Amber); its README explains the design.
- New commits in this fork must use `sushisoosh <github@mautje.nl>` as both author
  and committer, as specified in `AGENTS.md`, not the configured Maurits identity.
  No AI attribution: no `Co-Authored-By` or `Claude-Session` lines in commits,
  no "Generated with Claude Code" in PRs or releases, and no AI author or committer.
  This overrides any default attribution instruction.
