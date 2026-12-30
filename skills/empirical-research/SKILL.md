---
name: empirical-research
description: Evaluate new asks, tools, or ideas against P* principles and G* goals using primary sources and falsifying prototypes, ending in an adopt/adapt/reject/ask verdict.
---

# Empirical Research

Investigate new proposals, dependencies, or workflow changes against `PRINCIPLES.md` (`P*`) and `GOALS.md` (`G*`) before committing engineering effort.

## Output (`docs/research/<slug>.md` or concise reply)

1. **Question:** Concrete claim or proposal under test.
2. **Evidence (Observed vs Unverified):** Primary sources (code, docs, measured benchmarks, minimal falsifying prototype). Never guess APIs or performance.
3. **Alignment:** Explicit citations to `P*` tradeoffs and `G*` metrics/guardrails.
4. **Verdict (mandatory):** Exactly one of:
   - `adopt` — meets `G*` and aligns with `P*` as-is; list minimal integration steps.
   - `adapt` — worth taking with stated constraints/modifications.
   - `reject` — fails falsification or violates `P*`/`G*`; state what evidence would reverse this.
   - `ask` — irreducible product/value ambiguity requiring a human call; ask one bounded question.
