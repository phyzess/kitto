# Kitto

Portable personal configuration, rules, skills, and CLI (`kitto`) for Pi, Codex, DeepSeek Harness (DSH), and Antigravity (`agy`).

> Personal setup repository — breaking changes are not version-gated for external users.

## Quick start

```sh
./setup.sh --agents pi,codex,dsh,agy
```

Use `kitto --help` and `kitto <subcommand> --help` for live CLI usage (`status`, `sync`, `update`, `hosts`, `memory`, `worktree`, `route`, `scope`, `remove`).

## Development

```sh
npm ci --ignore-scripts
npm run fmt
npm run preflight
```

Repository invariants and threat boundaries live in [AGENTS.md](AGENTS.md), [ADR 007](docs/adr/007-threat-model.md), and [docs/comment-policy.md](docs/comment-policy.md).
