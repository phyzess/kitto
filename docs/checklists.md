# Agent Execution Checklists

Short operational checklists for keeping changes minimal, verification honest, and sessions clean.

## 1. Pre-Write Checklist

- [ ] **Branch check:** Run `git branch --show-current` and confirm you are not writing directly onto a mainline branch (`main` / `master` / `develop`) unless explicitly intended.
- [ ] **Minimal-impact scope:** Confirm every planned edit is directly required by the task—no speculative abstractions, defensive wrappers, or drive-by refactors.
- [ ] **Path normalization:** Normalize paths with `realpath` / `sameLocation` when comparing symlinked directories or `TMPDIR` locations.
- [ ] **Opening gate (T1/T2):** Output the 3-line gate (`tier:`, `team:`, `gate:`) before asking clarifying questions, spawning workers, or editing files.

## 2. Pre-Done Verification Checklist

- [ ] **Targeted tests only:** Run the focused tests covering changed code paths. Leave full test suites, builds, and E2E runs to PR gates unless explicitly requested.
- [ ] **Observed vs. Unverified separation:** Report what was actually observed via commands and outputs (**Observed**) separately from what was skipped, inferred, or only checked via indirect proxy signals (**Unverified**). Never claim end-to-end pass from proxy signals alone (e.g., a resolved promise or cleared spinner).
- [ ] **Reproducible evidence:** Include exact `commandsRun`, exit codes, and `changedPaths`.
- [ ] **Clean diff check:** Verify `git diff` stays within `inScope` and leaves no temporary debug files, `.bak` backups, or commented-out dead code.

## 3. Handoff & Cleanup Checklist

- [ ] **Stop spawned background processes:** Terminate any local dev servers, file watchers, or background processes started during the session.
- [ ] **No CI polling loops:** When waiting on CI or long remote builds, yield control back to the user instead of polling in a `sleep` loop.
- [ ] **Safe worktree archival:** Preview `kitto worktree archive` first, verify no other active process has its CWD inside the worktree, and run `--apply` from the primary repo (`mainRepo`).
- [ ] **Context-budget handoff:** When approaching the `200K` soft prompt redline or wrapping up a milestone, write a vault handoff (`handoff.ts --vault`) and recommend `/compact` or a fresh session.
