#!/usr/bin/env python3
"""Deterministic Woodpecker CI status & failure-log inspector.

Reads WOODPECKER_SERVER and WOODPECKER_TOKEN from process env or an .env file
(WOODPECKER_ENV_FILE, /home/project/.env, /home/projects/.env, or
~/.config/woodpecker/.env). Never prints credentials.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from typing import Any

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
USER_AGENT = "kitto-woodpecker-ci/1.0"


def default_env_paths() -> list[str]:
    paths: list[str] = []
    from_env = os.environ.get("WOODPECKER_ENV_FILE")
    if from_env:
        paths.append(from_env)
    paths.extend(
        [
            "/home/project/.env",
            "/home/projects/.env",
            os.path.expanduser("~/.config/woodpecker/.env"),
        ]
    )
    return paths


def load_config(env_file: str | None) -> tuple[str, str]:
    values: dict[str, str] = {}
    candidates = [env_file] if env_file else default_env_paths()
    for path in candidates:
        if path and os.path.isfile(path):
            with open(path, encoding="utf-8") as fh:
                for raw in fh:
                    line = raw.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    key, val = line.split("=", 1)
                    values[key.strip()] = val.strip().strip("\"'")
            break
    server = (os.environ.get("WOODPECKER_SERVER") or values.get("WOODPECKER_SERVER") or "").strip().rstrip("/")
    token = (os.environ.get("WOODPECKER_TOKEN") or values.get("WOODPECKER_TOKEN") or "").strip()
    if not server or not token:
        sys.stderr.write(
            "wp-ci: missing WOODPECKER_SERVER or WOODPECKER_TOKEN "
            "(checked process env and default .env paths)\n"
        )
        sys.exit(2)
    return server, token


def api_get(server: str, token: str, path: str, timeout: int = 30) -> Any:
    req = urllib.request.Request(
        f"{server}/api{path}",
        headers={
            "Authorization": f"Bearer {token}",
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        sys.stderr.write(f"wp-ci: HTTP {err.code} on {path}\n")
        sys.exit(1)
    except urllib.error.URLError as err:
        sys.stderr.write(f"wp-ci: network error on {path}: {err.reason}\n")
        sys.exit(1)


def detect_git_repo_slug() -> str | None:
    proc = subprocess.run(
        ["git", "remote", "get-url", "origin"],
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        return None
    url = proc.stdout.strip()
    match = re.search(r"[:/]([^/:]+/[^/]+?)(?:\.git)?$", url)
    return match.group(1) if match else None


def resolve_repo_id(server: str, token: str, repo_id: int | None, repo_slug: str | None) -> int:
    if repo_id is not None:
        return repo_id
    slug = (repo_slug or detect_git_repo_slug() or "").strip().lower()
    repos = api_get(server, token, "/user/repos?all=false")
    if isinstance(repos, list):
        if slug:
            for item in repos:
                full_name = str(item.get("full_name") or "").lower()
                if full_name == slug and item.get("id") is not None:
                    return int(item["id"])
        if len(repos) == 1 and repos[0].get("id") is not None:
            return int(repos[0]["id"])
    sys.stderr.write(
        f"wp-ci: could not resolve Woodpecker repo ID for '{slug or '<unknown>'}'; "
        "pass --repo <owner/name> or --repo-id <id>\n"
    )
    sys.exit(2)


def find_pr_pipeline(
    server: str,
    token: str,
    repo_id: int,
    pr: int,
    head: str | None = None,
    max_pages: int = 5,
) -> dict[str, Any]:
    ref_prefix = f"refs/pull/{pr}/"
    for page in range(1, max_pages + 1):
        items = api_get(server, token, f"/repos/{repo_id}/pipelines?page={page}&perPage=50")
        if not items:
            break
        for pipe in items:
            ref = str(pipe.get("ref") or "")
            if pipe.get("event") != "pull_request" or not ref.startswith(ref_prefix):
                continue
            commit = str(pipe.get("commit") or "")
            if head and not commit.startswith(head):
                continue
            return pipe
    sys.stderr.write(f"wp-ci: no pipeline found for PR #{pr}" + (f" head {head}" if head else "") + "\n")
    sys.exit(1)


def list_steps(detail: dict[str, Any]) -> list[dict[str, Any]]:
    steps: list[dict[str, Any]] = []
    for wf in detail.get("workflows") or []:
        for child in wf.get("children") or []:
            steps.append(child)
    return steps


def decode_logs(entries: list[dict[str, Any]], strip_ansi: bool = True) -> str:
    chunks: list[str] = []
    for entry in entries or []:
        data = entry.get("data")
        if not data:
            continue
        text = base64.b64decode(data).decode("utf-8", errors="replace")
        chunks.append(ANSI_RE.sub("", text) if strip_ansi else text)
    return "".join(chunks)


def print_pipeline_summary(detail: dict[str, Any], as_json: bool) -> None:
    steps = list_steps(detail)
    summary = {
        "number": detail.get("number"),
        "status": detail.get("status"),
        "event": detail.get("event"),
        "ref": detail.get("ref"),
        "commit": detail.get("commit"),
        "steps": [
            {
                "id": s.get("id"),
                "name": s.get("name"),
                "state": s.get("state"),
                "exit_code": s.get("exit_code"),
            }
            for s in steps
        ],
    }
    if as_json:
        print(json.dumps(summary, indent=2, ensure_ascii=False))
        return
    print(f"Pipeline #{summary['number']} [{summary['status']}] ref={summary['ref']} commit={str(summary['commit'])[:12]}")
    for s in summary["steps"]:
        code = f" (exit {s['exit_code']})" if s["exit_code"] else ""
        print(f"  - {s['name']:18s} {s['state']:10s} id={s['id']}{code}")


def print_step_log(
    server: str,
    token: str,
    repo_id: int,
    pipeline_num: int,
    step: dict[str, Any],
    tail: int,
    grep: str | None,
) -> None:
    sid = step["id"]
    entries = api_get(server, token, f"/repos/{repo_id}/logs/{pipeline_num}/{sid}", timeout=45)
    text = decode_logs(entries, strip_ansi=True)
    lines = text.splitlines()
    print(f"=== Pipeline #{pipeline_num} / step {step['name']} (id={sid}, state={step['state']}, exit={step.get('exit_code')}) ===")
    if grep:
        pat = re.compile(grep)
        matched = [line for line in lines if pat.search(line)]
        for line in matched[-tail:]:
            print(line)
    else:
        for line in lines[-tail:]:
            print(line)


def main() -> None:
    parser = argparse.ArgumentParser(description="Inspect Woodpecker CI pipelines and step failure logs.")
    parser.add_argument("--env-file", default=None, help="Path to .env file with WOODPECKER_SERVER and WOODPECKER_TOKEN")
    parser.add_argument("--repo", default=None, help="Repository slug (owner/name); defaults to git origin remote")
    parser.add_argument("--repo-id", type=int, default=None, help="Woodpecker numeric repo ID (overrides --repo)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_status = sub.add_parser("status", help="Show pipeline status and step states")
    p_status.add_argument("--pr", type=int, help="Pull request number")
    p_status.add_argument("--pipeline", type=int, help="Pipeline number")
    p_status.add_argument("--head", default=None, help="Optional commit SHA prefix")
    p_status.add_argument("--json", action="store_true", help="Output JSON")

    p_logs = sub.add_parser("logs", help="Fetch step logs for a pipeline")
    p_logs.add_argument("--pipeline", type=int, required=True, help="Pipeline number")
    p_logs.add_argument("--step", default=None, help="Step name or numeric ID (default: all failed steps)")
    p_logs.add_argument("--tail", type=int, default=80, help="Lines to print from end (default: 80)")
    p_logs.add_argument("--grep", default=None, help="Optional regex filter")

    p_fail = sub.add_parser("pr-failure", help="Show latest pipeline status and failed step logs for a PR")
    p_fail.add_argument("--pr", type=int, required=True, help="Pull request number")
    p_fail.add_argument("--head", default=None, help="Optional commit SHA prefix")
    p_fail.add_argument("--tail", type=int, default=80, help="Lines to print per failed step (default: 80)")
    p_fail.add_argument("--grep", default=None, help="Optional regex filter")

    args = parser.parse_args()
    server, token = load_config(args.env_file)
    repo_id = resolve_repo_id(server, token, args.repo_id, args.repo)

    if args.cmd == "status":
        if args.pipeline:
            num = args.pipeline
        elif args.pr:
            num = find_pr_pipeline(server, token, repo_id, args.pr, args.head)["number"]
        else:
            sys.stderr.write("wp-ci status: pass --pr or --pipeline\n")
            sys.exit(2)
        detail = api_get(server, token, f"/repos/{repo_id}/pipelines/{num}")
        print_pipeline_summary(detail, args.json)
        return

    if args.cmd == "logs":
        detail = api_get(server, token, f"/repos/{repo_id}/pipelines/{args.pipeline}")
        steps = list_steps(detail)
        if args.step:
            targets = [s for s in steps if s.get("name") == args.step or str(s.get("id")) == args.step]
        else:
            targets = [s for s in steps if s.get("state") in ("failure", "error", "killed")]
        if not targets:
            sys.stderr.write(f"wp-ci: no matching steps in pipeline #{args.pipeline}\n")
            sys.exit(1)
        for step in targets:
            print_step_log(server, token, repo_id, args.pipeline, step, args.tail, args.grep)
        return

    if args.cmd == "pr-failure":
        pipe = find_pr_pipeline(server, token, repo_id, args.pr, args.head)
        num = pipe["number"]
        detail = api_get(server, token, f"/repos/{repo_id}/pipelines/{num}")
        print_pipeline_summary(detail, as_json=False)
        failed = [s for s in list_steps(detail) if s.get("state") in ("failure", "error", "killed")]
        if not failed:
            print("No failed steps in this pipeline.")
            return
        for step in failed:
            print_step_log(server, token, repo_id, num, step, args.tail, args.grep)


if __name__ == "__main__":
    main()
