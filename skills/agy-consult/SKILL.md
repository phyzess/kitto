---
name: agy-consult
description: Ask the local Google Antigravity CLI (agy) for an independent second opinion, plan, or design, diff, or copy review. Use when the user asks for another perspective, requests Gemini or agy, or a T2 task needs a cross-family third opinion.
---

# agy-consult

`agy-ask` runs the local Antigravity CLI (`agy`) in print mode and returns one answer. agy stays the agent: it owns its system prompt, tools and conversation. The wrapper sets the model, effort, working directory and session permissions, then prints the answer.

Use the operator's signed-in Antigravity CLI. Each call starts a separate `agy` process.

## Interface

```
~/.agents/bin/kitto-node ~/.agents/skills/agy-consult/scripts/agy-ask.ts [-C DIR] [-m MODEL] [-e EFFORT] [-t TIMEOUT] [-r CONV] [--json-schema FILE] [--write] [--selftest] "PROMPT"
```

- For deployments elsewhere, resolve `scripts/agy-ask.ts` against the skill's base directory.
- stdout carries the answer. stderr reports status, model, token counts, duration and conversation ID.
- Exit 0 answer, 1 failure or empty answer, 2 bad usage, 64 unknown flag.
- `-m` accepts a base model such as `gemini-4-neon` with `-e high`, or a full ID such as `gemini-4-hydrogen-high` or `claude-opus-5-5-high`. A full ID omits `--effort` unless `-e` or `AGY_ASK_EFFORT` sets it explicitly. The defaults are `gemini-4-neon` and `high`. When invoking from inside an `agy` session for independent review, pass an explicit `-m` from a different model family than the current session.
- `-t` accepts durations like `30s` or `15m`, bare seconds like `60`, and `0` to wait until the turn completes. The default is `15m`.
- `-r <conv-id>` continues that conversation for revision rounds.
- `--selftest` runs against a stub and spends no quota.
- Pass `-C <absolute project dir>` to set the repository context.

## Recipes

**Independent plan.** Pass the original requirements and constraints.

```
~/.agents/bin/kitto-node ~/.agents/skills/agy-consult/scripts/agy-ask.ts -C /abs/repo "Requirements: <user's words>. Constraints: <facts>. Produce one implementation plan with tradeoffs. Do not read any draft plan."
```

Then diff it against your own plan and keep only points you can defend.

**Second opinion on a diff.** Pipe the diff into the wrapper. `agy-ask.ts` reads piped stdin and appends it to the prompt because `agy -p` ignores stdin directly. For a prompt supplied entirely on stdin, omit the positional prompt.

```
git diff origin/main...HEAD | ~/.agents/bin/kitto-node ~/.agents/skills/agy-consult/scripts/agy-ask.ts -C /abs/repo "Review this diff for correctness risks only. Quote line numbers."
```

**Copy and interaction review.** State the audience, the goal and the current strings, then ask for a rewrite with reasons. Verify each suggestion against what the screen actually does.

**Revision round.** Resume the conversation and describe the specific disagreement.

```
~/.agents/bin/kitto-node ~/.agents/skills/agy-consult/scripts/agy-ask.ts -r <conv-id> "Point 3 assumes a queue we do not have. Rework only that section."
```

## Rules

- Default read-only mode is a best-effort guard against accidental writes. It provides no security sandbox. The session pairs read-only `permissions.allow` rules with `permissions.deny` rules for write tools, mutating Git and file commands, interpreters, and shells. The deny rules override matching entries in the user's `settings.json` allowlist. Use `--write` to drop the session override only when the user asks agy to edit or produce files.
- Check every concrete claim against the repository before adopting it.
- Do not paste secrets, tokens or full environment dumps into a prompt.
- One call does real work; do not fan out for a question you could answer from files you already read.

## Failure modes

- **Empty answer with `status: SUCCESS`** can follow a denied tool call. Confirm the task needs only reads and pipe any missing context into the prompt.
- **Wrong repository view** — missing `-C`, or the task needs a branch that is not checked out. Use a worktree.
- **Prompt too large (>100 KiB)** — piped diffs go through `-p` argv and hit OS argument limits (`MAX_ARG_STRLEN`). Filter the diff to target files, or pass `-C` and let `agy` read files directly.
- **Timeout** — raise `-t`; a large plan at high effort takes minutes.
- **`agy` not found** — install Antigravity CLI and sign in once with `agy`, or set `AGY_BIN`.
