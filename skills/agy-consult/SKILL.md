---
name: agy-consult
description: Delegate a read-only task to a second agent, the local Google Antigravity CLI (agy, Gemini 4 Neon), and bring its answer back. Use when the user asks for an independent second opinion, a parallel plan, or a design/diff/copy review from another model, or when Gemini is the requested voice. Not for edits, and not for questions you can answer from files you already read.
---

# agy-consult

`agy-ask` runs the local Antigravity CLI (`agy`) in print mode and returns one answer. agy stays the agent: it owns its system prompt, tools and conversation. The wrapper only pins model, effort, working directory and a read-only permission set, then prints the answer.

The call draws on the operator's Antigravity subscription, not an API key. Each call is a separate `agy` process: no system prompt injection, no replay of another model's history.

## Interface

```
node <this skill directory>/agy-ask.mjs [-C DIR] [-m MODEL] [-e EFFORT] [-t TIMEOUT] [-r CONV] [--json-schema FILE] "PROMPT"
```

- The skill loader prints this skill's base directory; resolve `agy-ask.mjs` against it. For the default deployment that is `~/.agents/skills/agy-consult/agy-ask.mjs`.
- stdout is the answer alone; stderr carries `agy SUCCESS | model/effort | tokens | duration | conv <id>`.
- Exit 0 answer, 1 failure or empty answer, 2 bad usage, 64 unknown flag.
- Defaults: `gemini-4-neon`, effort `high`, 15m.
- `-r <conv-id>` continues that conversation for revision rounds.
- `--selftest` runs against a stub and spends no quota.
- Always pass `-C <absolute project dir>`. agy reads relative to its working directory, and the wrong directory produces confident nonsense.

## Recipes

**Independent plan.** Pass the raw requirement and the constraints, never your own draft or your leaning:

```
node "$SKILL/agy-ask.mjs" -C /abs/repo "Requirements: <user's words>. Constraints: <facts>. Produce one implementation plan with tradeoffs. Do not read any draft plan."
```

Then diff it against your own plan and keep only points you can defend.

**Second opinion on a diff.** agy cannot see another branch, so materialise the diff first:

```
git diff origin/main...HEAD | node "$SKILL/agy-ask.mjs" -C /abs/repo "Review this diff for correctness risks only. Quote line numbers."
```

**Copy and interaction review.** State the audience, the goal and the current strings, then ask for a rewrite with reasons. Verify each suggestion against what the screen actually does.

**Revision round.** Feed the answer back with the specific disagreement instead of restarting:

```
node "$SKILL/agy-ask.mjs" -r <conv-id> "Point 3 assumes a queue we do not have. Rework only that section."
```

**Parallel batch.** Independent tasks: start several calls with `&` and `wait`, each writing to its own file, or use the host's background-job support. Keep it at three or fewer at once; each call is a full agent run.

## Rules

- Read-only by default. `--write` drops the read-only permission set; use it only when the user asked agy to produce files, and never on files another agent is editing.
- Send the brief, not your conclusion. Contamination destroys the value of an independent take.
- Verify before adopting: agy confidently invents APIs and paths. Check every concrete claim against the repository.
- Do not paste secrets, tokens or full environment dumps into a prompt.
- One call does real work; do not fan out for a question you could answer from files you already read.

## Failure modes

- **Empty answer with `status: SUCCESS`** — a tool call was denied and agy discards the whole response. Confirm the task needs only reads; if it needs another command, run that command yourself and pipe the output into the prompt.
- **Wrong repository view** — missing `-C`, or the task needs a branch that is not checked out. Use a worktree.
- **Timeout** — raise `-t`; a large plan at high effort takes minutes.
- **`agy` not found** — install Antigravity CLI and sign in once with `agy`, or set `AGY_BIN`.
