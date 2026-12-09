# ADR 007: Threat model for defensive code

Status: accepted.

## Decision

Kitto's user is one owner running Kitto on machines they control. It defends against accidents and mistakes, not against an adversary.

**In scope:**
- **Loss of user-owned configuration:** Setup and sync preserve user-written host config and local overrides; preview matches apply.
- **Credential leakage:** MCP definitions with tokens, userinfo URLs, or secret-like headers are kept out of synced sources.
- **Host state corruption:** Failed deployments preserve the previous verified runtime; host configs are parsed structurally and edited minimally.
- **Concurrent runs:** Write locks record ownership and distinguish live, dead, and unverifiable owners.
- **Environmental variance:** Symlinked `TMPDIR`, slow version-manager shims, and eventually consistent registries are handled via bounded waits and `sameLocation`.

**Out of scope:**
- Malicious local users, tampered host binaries/packages beyond pinned versions, adversarial repo contents beyond credential scanning, compromised accounts/remotes, DoS, and undocumented host guarantees.

**Rule:** Every defensive branch, validation, or lock must map to an in-scope threat above. Guards for out-of-scope threats are not added and existing ones may be removed.
