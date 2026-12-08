---
name: agy-swarm
description: Bridge Kitto dev-orchestration contracts, cross-family review gates, and quota failover onto Antigravity (agy) native swarm. Use ONLY when the user invoked /swarm, this conversation already has an active swarm, or the user explicitly approved swarm in a T2 plan.
---

# agy-swarm

Use this skill to apply Kitto's `dev-orchestration` gates inside an Antigravity (`agy`) `swarm` without conflicting with `agy`'s built-in `native_swarm` coordination rules.

## 1. Activation boundary (hard gate)

- **Never start a swarm unprompted.** Invoke `swarm{action:"add"}` only when:
  1. the user explicitly ran `/swarm`,
  2. the current conversation already has an active swarm, or
  3. a T2 plan compared `run_workflow` vs `swarm` and the user explicitly approved launching `swarm`.
- For single-file or tightly coupled work (T0 / 1-slice T1), keep work in the main agent or `invoke_subagent`; do not open a swarm.

## 2. Mapping Kitto contracts onto swarm briefs

Every worker brief posted via `swarm{action:"add"}` must include Kitto's §4 task contract concisely (workers start fresh and see only their brief + board `#seq` references):

- `objective`: one-sentence verifiable deliverable.
- `inScope` / `outOfScope`: disjoint owned paths — never assign two writers to the same file.
- `verify`: exact repository command(s) the worker must run before posting `@coordinator [done]`.
- `workspace`: use `workspace:"share"` whenever 2+ writers edit or run locked builds (`git`, `cargo`, `npm`, `vp`) concurrently; keep readers and `@verifier` on `workspace:"inherit"`. Land verified changes before calling `swarm{action:"kill"}`.

## 3. Cross-family independent `@verifier`

- Check `swarm{action:"models"}` when the user approved cross-family verification inside the swarm.
- Pin `@verifier` to a model from a **different family** than the implementing authors (for example, `claude-opus-5-5-high` or `claude-sonnet-5-5-high` when authors run Gemini 4, or `gemini-4-neon-high` when authors run Claude 5.5).
- State the chosen `@verifier` model in the T2 plan before spawning so model selection honors both Kitto Gate #2 and `agy`'s user-consent rule for non-default swarm worker models.
- `@verifier` never edits product files; it reports `verdict` + structured `findings` (`file`, `line`, `severity`, `requiredFix`) directly to the owning author by `@name`.

## 4. Review-round cap & quota failover

- Enforce Kitto Gate #4: **at most 2 review → fix → re-review rounds** per slice. Stop before round 3 and escalate the concrete conflict to the user.
- On a `[quota]` warning or quota failure on any member:
  1. Record the failure via `kitto route report-failure --pool antigravity --upstream antigravity --model <model> --kind quota --window <5h|weekly>`.
  2. Check `swarm{action:"models"}` for a healthy alternative in an available quota bucket.
  3. Switch the waiting member in place with `swarm{action:"model", name, model}` (never `kill` + `add` to preserve warm context) and tell the user which model hit quota and what replaced it.

## 5. Clean closeout

- Require concrete `commandsRun` + exit codes in `[done]` posts before accepting any slice.
- Land all isolated `share`/`branch` edits into the working copy, run final targeted verification, `kill` finished task workers (leaving `narrator`/`monitor` alive unless asked), and post one closing `[done] <summary>` line with no `@` mention.
