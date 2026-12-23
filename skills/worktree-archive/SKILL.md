---
name: worktree-archive
description: Safely archive the current linked Git worktree or garbage-collect stale merged worktrees via `kitto worktree` when wrapping up a task or preparing to exit an agent session.
---

# Worktree Archive

Use this skill when the user wants to wrap up, archive, or clean up a Git worktree before exiting an agent session (e.g., "archive worktree", "归档退出", "收尾清理", "kdone", or "clean stale worktrees").

## Procedure

1. **Always preview first (read-only)**:
   ```sh
   kitto worktree archive
   ```
   Or for a specific worktree path / batch cleanup:
   ```sh
   kitto worktree status
   kitto worktree gc --age 7
   ```
2. **Inspect safety verdict**:
   - **`[archive]`**: worktree is clean and its branch is either pushed to remote or merged into the default branch. Proceed to apply after confirmation (or immediately when the user explicitly asked to archive & finish).
   - **`[blocked]`**: worktree has uncommitted/untracked files or unpushed commits. Report the exact reason and ask whether to commit/push first, keep it, or force-archive (`--force`). Never pass `--force` without explicit user confirmation.
3. **Apply safely**:
   - Never delete the shell's active working directory while remaining inside it; pass the target path from the main repo root (or run `kdone` / `kdone -q` from the shell):
     ```sh
     kitto worktree archive "<worktree-path>" --apply
     ```
   - Pass `--delete-branch` only when the user asks to also drop the local merged branch.
4. **Report completion**:
   - Show the archived path, preserved/deleted branch status, and remind the user they can now safely exit the session (or use `kdone -q` directly in Zsh/Nushell next time).
