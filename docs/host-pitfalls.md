# Host Pitfalls & Platform Gotchas

Concise field reference for recurring failure modes across Kitto-managed agent hosts (`pi`, `agy`, `codex`, `claude-code`) and common OS/runtime traps.

## Host-Specific Pitfalls

### `pi`
- **Nushell vs Bash mismatch:** When Pi's default shell is Nushell, avoid Bash-only syntax (`&&`, `||`, `2>&1`, `mktemp -d ...XXXXXX`). Use `;` or `try`, `mktemp -d`, and `save -f` when overwriting existing files. Load the `nushell` skill when unsure.
- **Edit/hashline churn & tool schema retries:** Re-read the target region before batch-editing to avoid stale line numbers or hashes. When a tool call fails schema validation, inspect the tool's parameter definition once instead of guessing parameter names in a retry loop.
- **Silent `defaultModel` fallback:** Validate `defaultProvider`/`defaultModel` against the installed model catalog before launch—an unresolvable `defaultModel` can silently fall back to a flagship model.
- **Sandboxed file-execution boundaries:** Tools such as `ctx_execute_file` block paths outside the active workspace (e.g., `/tmp`, `~/Downloads`). Keep scripts and scratch inputs inside the workspace or use an explicitly allowed path.

### `agy` (Antigravity CLI)
- **Sandbox permission loops:** Commands accessing paths outside the active workspace (e.g., `~/.local/share/kitto/`, `~/.agents/` state writes) or requiring network access (`gh`, `glab`, `npm`) will fail inside the default sandbox. Do not retry 3x inside the sandbox or elevate an entire chained command—split out only the single step that requires unsandboxed execution.
- **Same-family review self-invocation:** `agy` exposes both Google Gemini and Anthropic Claude families. When invoking `run-worker.ts --host agy` or `agy -p` for independent review, always pass an explicit cross-family `--model` (same-family read-only self-invocation is blocked by `kitto-guards`).

### `codex`
- **Long-session token burn without compaction:** Watch the `200K` soft prompt redline; write a handoff and compact or rotate sessions before context balloons.
- **Over-abstraction & scope creep:** Run a minimal-diff check before writing—avoid adding speculative wrapper layers or unrequested refactors.
- **Worktree/branch confusion:** Verify `git branch --show-current` before editing so changes do not land on mainline or the wrong worktree.

### `claude-code`
- **Shared hook guards:** `integration/claude-hooks/pre-tool-use.ts` delegates `Bash` tool calls to `integration/agy-hooks/pre-tool-use.ts`, so destructive-command confirmation and same-family review denial stay aligned with `agy` and `pi`.
- **Headless auth isolation:** `run-worker.ts --host claude` scrubs `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` by default so headless workers use the local subscription login rather than metered API keys.

## Generic Platform Gotchas

- **macOS WebKit / Electron / Chromium memory profiling:** Measure physical memory with `footprint` (or Activity Monitor *Memory* / *Phys Footprint*), **never** `ps` RSS—RSS can underreport compressed and IOSurface-backed memory by >30x.
- **Cross-origin iframe load-failure detection:** Use an explicit `postMessage` readiness handshake with a timeout; never rely on `iframe.onload` / `iframe.onerror` (HTTP error responses still fire `onload`, and cross-origin failures are suppressed).
- **`npm ci` optional native bindings:** On slow or flaky registries, `npm ci` can silently omit optional platform-specific native packages (e.g., `@ast-grep/napi-*`, native bundler/linter binaries). Verify required native bindings explicitly in CI.
- **Symlinked `TMPDIR` and `git rev-parse --show-toplevel`:** Git returns canonical realpaths while shell `PWD` may be symlinked (e.g., `/var` vs `/private/var` on macOS). Always normalize paths with `realpath` / `sameLocation` before comparing locations.
