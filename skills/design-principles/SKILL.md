---
name: design-principles
description: Define, evaluate, and apply durable architectural tradeoffs (P1..) in PRINCIPLES.md. Mechanical rules live in code; this skill holds irreducible judgment.
---

# Design Principles

Capture durable, non-obvious project decisions in `PRINCIPLES.md` using stable IDs (`P1`, `P2`, ...).

## Entry Format

```markdown
### P1 — <Short Name>
- **Tradeoff:** When `<X>` conflicts with `<Y>`, choose `<X>` because `<Z>`.
- **Default:** Concrete default choice when ambiguity remains.
- **Hard invariant:** Condition that must never be violated (link the test/lint enforcing it).
```

## Rules

1. **Mechanical-first:** If a rule can be enforced by types, schemas, lints, hooks, or tests, put it in code and delete the prose.
2. **Real tension only:** Reject platitudes ("write clean code"). Every principle must rule out an otherwise reasonable alternative.
3. **Cite IDs:** Reference `P*` in design docs, reviews, and research verdicts. Revise or retire principles whose tradeoffs no longer hold.
