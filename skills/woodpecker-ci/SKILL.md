---
name: woodpecker-ci
description: Query Woodpecker CI pipeline status, step states, and failure logs via script. Use when a PR CI check fails, a Woodpecker pipeline needs log diagnosis, or checking CI progress without guessing.
---

# woodpecker-ci

Read-only Woodpecker CI inspector. Use the bundled script instead of writing ad-hoc HTTP calls or guessing from local runs.

## Credentials & repo detection

`scripts/wp-ci.py` reads `WOODPECKER_SERVER` and `WOODPECKER_TOKEN` from process env or `.env` (`WOODPECKER_ENV_FILE`, `/home/project/.env`, `/home/projects/.env`, or `~/.config/woodpecker/.env`). Never print or echo the token.

Repository ID is resolved automatically from `git remote get-url origin` (override with `--repo <owner/name>` or `--repo-id <id>`).

## Commands

```sh
# Diagnose a failing PR in one shot (summary + ANSI-stripped tail of every failed step)
python3 ~/.agents/skills/woodpecker-ci/scripts/wp-ci.py pr-failure --pr <PR_NUMBER> [--head <SHA_PREFIX>] [--tail 80]

# Check pipeline and step status
python3 ~/.agents/skills/woodpecker-ci/scripts/wp-ci.py status --pr <PR_NUMBER> [--head <SHA_PREFIX>] [--json]
python3 ~/.agents/skills/woodpecker-ci/scripts/wp-ci.py status --pipeline <PIPELINE_NUMBER> [--json]

# Read or filter a specific step's log
python3 ~/.agents/skills/woodpecker-ci/scripts/wp-ci.py logs --pipeline <PIPELINE_NUMBER> [--step <STEP_NAME>] [--tail 120] [--grep "Error:|FAIL|✘"]
```

## Boundaries

- Read-only inspection only; never trigger/cancel pipelines or print token values.
- Before editing code for a CI failure, obtain the exact failing step name, exit code, and failing assertion from `wp-ci.py`.
