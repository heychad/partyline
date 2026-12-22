# PartyLine repository instructions

## After each revision

- Test each completed revision, commit only the reviewed changes, and push the current branch to its GitHub upstream without waiting for a separate request. Verify the remote commit.
- Rebuild the signed macOS app and DMG for each app revision. Verify both and report the commit and build version. Identify any differences between the pushed source and the installed release.
- Keep recording and processing uninterrupted. Build separately while either is active and defer any app replacement or restart until PartyLine is idle.
- Follow any explicit hold from Chad. If a check fails, fix it and retry, or report what remains blocked.

## Agent parity

Agent parity is part of the definition of done.

- Every new or changed human-facing action and meaningful app state must have an equivalent through PartyLine's agent tools.
- Human controls and agent tools must use the same underlying logic, validation, persistence, and events.
- Update the tool schemas, native adapter, permission rules, parity inventory, and tests in the same change as the feature.
- Expose progress, completion, errors, and recovery actions—including operations that finish asynchronously.
- Keep agent actions visible in the human UI. Preserve human-controlled access permissions. Never return or log API-key values.
- Maintain [docs/partyline-agent-control.md](docs/partyline-agent-control.md) as the UI/native-command-to-tool inventory. Record any unsupported behavior explicitly.
- Test behavior, not merely command-name coverage: inputs, results, state changes, errors, and permissions must agree.
- Maintain the CI inventory-drift check and run the agent-control tests whenever relevant UI or native behavior changes.
- A feature is incomplete until its agent equivalent and tests work. Report unresolved parity gaps in the handoff and PR description.

The checks and their limits are documented in the inventory's **Maintenance and CI** section. Use the isolated tests while a recording is active. Do not launch, restart, repackage over, or change the running app to validate a source change during a recording.

## Build storage

- Stage isolated releases with `python3 scripts/stage-release-source.py SOURCE DESTINATION`. Choose the reviewed source tree for that release. The script skips build output and links the source tree’s installed frontend dependencies.
- Reuse the workspace’s `target/` for release builds. For standalone Rust checks, share `CARGO_TARGET_DIR="$repo/target/checks"` across runs, with `repo` set to the PartyLine checkout. Set `CARGO_INCREMENTAL=0` for one-off checks.
- After installation and verification, remove the staging tree’s generated frontend output and redundant app copies. Keep the current signed DMG, one verified rollback app, and any source or test evidence that exists only in the staging tree. Check active builds and previews before pruning.
