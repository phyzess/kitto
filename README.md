# Kitto

Portable personal configuration, rules, skills, and CLI (`kitto`) for Pi, Codex, DeepSeek Harness (DSH), Antigravity (`agy`), and Claude Code (`claude`).

> Personal setup repository — breaking changes are not version-gated for external users.

## Quick start

```sh
./setup.sh --agents pi,codex,dsh,agy,claude
```

Use `kitto --help` and `kitto <subcommand> --help` for live CLI usage (`status`, `sync`, `update`, `hosts`, `memory`, `route`, `remove`).

## Development

```sh
npm ci --ignore-scripts
npm run fmt
npm run preflight
```

Repository invariants and threat boundaries live in [AGENTS.md](AGENTS.md) and [ADR 007](docs/adr/007-threat-model.md).
