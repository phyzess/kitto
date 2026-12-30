---
name: project-goals
description: Define measurable project and subsystem success criteria (G1..) with baselines, targets, guardrails, and fail-closed verification commands in GOALS.md.
---

# Project Goals

Define how success is measured for the project and each subsystem in `GOALS.md` using stable IDs (`G1`, `G2`, ...).

## Entry Format

```markdown
### G1 — <Goal Name> (Priority: P0|P1|P2)
- **Metric:** Exact observable quantity.
- **Baseline → Target:** Measured current value → required threshold.
- **Guardrail:** Metric that must not regress while optimizing this goal.
- **Verify:** Exact reproducible command (must fail closed; zero silent skips).
```

## Rules

1. **Ordered priority:** When two goals compete for engineering time or runtime budget, higher priority (`P0 > P1 > P2`) wins unless explicitly overridden.
2. **Observed over proxy:** Measure real behavior (latency, fault-injection kills, end-to-end assertions), never vanity metrics like raw coverage %.
3. **Exact-SHA evidence:** Record the commit SHA and command output whenever updating a baseline or claiming a target met.
