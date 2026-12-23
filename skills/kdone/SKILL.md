---
name: kdone
description: Safely archive the current linked Git worktree or garbage-collect stale merged worktrees via `kitto worktree` when wrapping up a task or preparing to exit an agent session. Invoke via `/kdone` or by asking to archive/wrap up the worktree.
---

# `/kdone` — Safe Worktree Archive

Use this skill when the user invokes `/kdone` or asks to wrap up, archive, or clean up a Git worktree before exiting an agent session (e.g., `/kdone`, "归档退出", "收尾清理", "archive worktree", or "clean stale worktrees").

Always invoke Kitto through its bound launcher `~/.agents/bin/kitto` (avoid bare `kitto` in minimal-PATH agent subshells).

## Procedure

1. **Always preview first (read-only)**:
   ```sh
   ~/.agents/bin/kitto worktree archive --json
   ```
   Or for repository-wide inspection / stale cleanup preview:
   ```sh
   ~/.agents/bin/kitto worktree status --json
   ~/.agents/bin/kitto worktree gc --age 7 --json
   ```
2. **Inspect safety verdict**:
   - **`archive`**: worktree is clean and its branch is either pushed to remote or merged into the default branch. Proceed to apply after confirmation (or immediately when the user explicitly ran `/kdone`).
   - **`blocked`**: worktree has uncommitted/untracked files or unpushed commits. Report the exact reason and ask whether to commit/push first, keep it, or force-archive (`--force`). Never pass `--force` without explicit user confirmation.
3. **Apply safely**:
   - Pass the target worktree path explicitly and run from outside the worktree (or from `mainRepo` returned by `--json`) so the shell's working directory is not deleted underneath it:
     ```sh
     cd "<mainRepo>" && ~/.agents/bin/kitto worktree archive "<worktree-path>" --apply
     ```
   - Pass `--delete-branch` only when the user asks to also drop the local merged branch.
4. **Report completion**:
   - Report the archived path and preserved/deleted branch status, and confirm the user can now safely exit the session (in Zsh/Nushell terminals, `kdone -q` performs the same archive and exits directly).
