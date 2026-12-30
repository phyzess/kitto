#!/usr/bin/env python3
"""Manage detached local loopback or Cloudflare Quick Tunnel previews for files, directories, or local ports."""

from __future__ import annotations

import argparse
import functools
import http.server
import json
import os
import re
import secrets
import shutil
import signal
import socket
import socketserver
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any


def _default_state_dir() -> Path:
    override = os.environ.get("REMOTE_PREVIEW_STATE_DIR")
    return Path(override).expanduser() if override else Path.home() / ".cache" / "remote-preview"


STATE_DIR = _default_state_dir()
STATE_FILE = STATE_DIR / "sessions.json"
LOG_DIR = STATE_DIR / "logs"
URL_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
SSH_ENV_VARS = ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY")


def ensure_dirs() -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    LOG_DIR.mkdir(parents=True, exist_ok=True)


def detect_default_mode(
    *,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
    dockerenv_exists: bool | None = None,
) -> str:
    """Choose 'local' on desktop machines and 'tunnel' on remote/headless/container hosts."""
    env_map = os.environ if env is None else env
    plat = sys.platform if platform is None else platform
    in_docker = Path("/.dockerenv").exists() if dockerenv_exists is None else dockerenv_exists

    if any(env_map.get(var) for var in SSH_ENV_VARS):
        return "tunnel"
    if in_docker or env_map.get("container"):
        return "tunnel"
    if plat == "darwin":
        return "local"
    if plat.startswith("linux"):
        if env_map.get("DISPLAY") or env_map.get("WAYLAND_DISPLAY"):
            return "local"
        return "tunnel"
    return "local"


def resolve_browser_open_cmd(
    url: str,
    *,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
    which: Callable[[str], str | None] = shutil.which,
) -> tuple[list[str] | None, str | None]:
    """Return (command, skip_reason) for opening url in a local desktop browser."""
    env_map = os.environ if env is None else env
    plat = sys.platform if platform is None else platform

    if any(env_map.get(var) for var in SSH_ENV_VARS):
        return None, "skipped --open in remote SSH session"

    if plat == "darwin":
        opener = which("open")
        if not opener:
            return None, "skipped --open ('open' not found in PATH)"
        return [opener, url], None

    if plat.startswith("linux"):
        if not (env_map.get("DISPLAY") or env_map.get("WAYLAND_DISPLAY")):
            return None, "skipped --open in headless environment (no DISPLAY/WAYLAND_DISPLAY)"
        opener = which("xdg-open")
        if not opener:
            return None, "skipped --open ('xdg-open' not found in PATH)"
        return [opener, url], None

    return None, f"skipped --open on unsupported platform '{plat}'"


def open_in_browser(
    url: str,
    *,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
    which: Callable[[str], str | None] = shutil.which,
    popen: Callable[..., Any] = subprocess.Popen,
) -> tuple[bool, str | None]:
    cmd, reason = resolve_browser_open_cmd(url, env=env, platform=platform, which=which)
    if cmd is None:
        return False, reason
    try:
        popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        return True, None
    except OSError as exc:
        return False, f"skipped --open (failed to launch {cmd[0]}: {exc})"


def _is_zombie_via_ps(pid: int) -> bool | None:
    ps_bin = "/bin/ps" if Path("/bin/ps").is_file() else shutil.which("ps")
    if not ps_bin:
        return None
    try:
        res = subprocess.run(
            [ps_bin, "-o", "stat=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=1.0,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    stat = res.stdout.strip()
    if res.returncode != 0 or not stat:
        return True
    return stat.startswith("Z")


def is_pid_alive(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.exists():
        try:
            fields = stat_path.read_text(encoding="utf-8", errors="replace").rsplit(")", 1)[-1].split()
            if fields and fields[0] in ("Z", "X"):
                return False
        except OSError:
            pass
        return True
    if not Path("/proc").exists():
        zombie = _is_zombie_via_ps(pid)
        if zombie is not None:
            return not zombie
    return True


def terminate_pid(pid: int | None, timeout: float = 3.0) -> None:
    if not pid or not is_pid_alive(pid):
        return
    try:
        os.killpg(pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            return
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not is_pid_alive(pid):
            return
        time.sleep(0.1)
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def is_url_tcp_reachable(url: str, timeout: float = 0.3) -> bool:
    parsed = urllib.parse.urlsplit(url)
    host = parsed.hostname
    if not host:
        return False
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def session_mode(meta: Mapping[str, Any]) -> str:
    mode = meta.get("mode")
    if mode in ("local", "tunnel"):
        return str(mode)
    return "tunnel" if meta.get("tunnel_pid") is not None else "local"


def is_session_alive(meta: Mapping[str, Any]) -> bool:
    mode = session_mode(meta)
    server_pid = meta.get("server_pid")
    if mode == "local":
        if server_pid is not None:
            return is_pid_alive(server_pid)
        target_url = str(meta.get("local_url") or meta.get("url") or "")
        return is_url_tcp_reachable(target_url)
    tunnel_alive = is_pid_alive(meta.get("tunnel_pid"))
    server_alive = True if server_pid is None else is_pid_alive(server_pid)
    return tunnel_alive and server_alive


def load_sessions() -> dict[str, dict[str, Any]]:
    if not STATE_FILE.exists():
        return {}
    try:
        data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def save_sessions(sessions: dict[str, dict[str, Any]]) -> None:
    ensure_dirs()
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(sessions, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(STATE_FILE)


def prune_sessions(sessions: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    alive: dict[str, dict[str, Any]] = {}
    changed = False
    for name, meta in sessions.items():
        if is_session_alive(meta):
            alive[name] = meta
        else:
            terminate_pid(meta.get("tunnel_pid"))
            terminate_pid(meta.get("server_pid"))
            changed = True
    if changed:
        save_sessions(alive)
    return alive


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def slugify_name(raw: str) -> str:
    slug = re.sub(r"[^a-z0-9-]+", "-", raw.lower()).strip("-")
    slug = re.sub(r"-{2,}", "-", slug)[:32].strip("-")
    return slug or f"preview-{secrets.token_hex(2)}"


class _ReusableHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True

    def server_bind(self) -> None:
        # Skip http.server.HTTPServer.server_bind()'s socket.getfqdn(host),
        # which can stall for 5-35s on macOS reverse-DNS/mDNS before listen().
        socketserver.TCPServer.server_bind(self)
        host, bound_port = self.server_address[:2]
        self.server_name = str(host)
        self.server_port = int(bound_port)


def run_static_server(mode: str, target: str, port: int, *, spa: bool = False) -> None:
    target_path = Path(target).resolve()

    class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
        def address_string(self) -> str:
            return str(self.client_address[0])

        def end_headers(self) -> None:
            self.send_header("Cache-Control", "no-store, must-revalidate")
            super().end_headers()

        def log_message(self, fmt: str, *args: Any) -> None:
            sys.stderr.write(f"[http] {self.address_string()} - {fmt % args}\n")
            sys.stderr.flush()

    if mode == "file":
        filename = target_path.name
        directory = str(target_path.parent)

        class SingleFileHandler(NoCacheHandler):
            def do_GET(self) -> None:
                parsed = urllib.parse.urlsplit(self.path)
                if parsed.path in ("/", "/index.html"):
                    self.path = "/" + urllib.parse.quote(filename)
                super().do_GET()

            def do_HEAD(self) -> None:
                parsed = urllib.parse.urlsplit(self.path)
                if parsed.path in ("/", "/index.html"):
                    self.path = "/" + urllib.parse.quote(filename)
                super().do_HEAD()

        handler = functools.partial(SingleFileHandler, directory=directory)
    elif spa:
        index_file = target_path / "index.html"

        class SpaHandler(NoCacheHandler):
            def _maybe_rewrite_spa_path(self) -> None:
                parsed = urllib.parse.urlsplit(self.path)
                translated = Path(self.translate_path(parsed.path))
                if translated.is_file():
                    return
                if translated.is_dir() and (translated / "index.html").is_file():
                    return
                unquoted = urllib.parse.unquote(parsed.path)
                last_segment = unquoted.rstrip("/").rsplit("/", 1)[-1]
                if Path(last_segment).suffix:
                    return
                if index_file.is_file():
                    self.path = "/index.html" + (f"?{parsed.query}" if parsed.query else "")

            def do_GET(self) -> None:
                self._maybe_rewrite_spa_path()
                super().do_GET()

            def do_HEAD(self) -> None:
                self._maybe_rewrite_spa_path()
                super().do_HEAD()

        handler = functools.partial(SpaHandler, directory=str(target_path))
    else:
        handler = functools.partial(NoCacheHandler, directory=str(target_path))

    with _ReusableHTTPServer(("127.0.0.1", port), handler) as httpd:
        mode_label = f"{mode}+spa" if spa else mode
        sys.stderr.write(f"[http] serving {mode_label} {target_path} on http://127.0.0.1:{port}\n")
        sys.stderr.flush()
        httpd.serve_forever()


def wait_for_tcp(
    host: str,
    port: int,
    timeout: float = 5.0,
    proc: subprocess.Popen[Any] | None = None,
) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc is not None and proc.poll() is not None:
            return False
        try:
            with socket.create_connection((host, port), timeout=0.5):
                return True
        except OSError:
            time.sleep(0.1)
    return False


def wait_for_tunnel_url(log_path: Path, tunnel_pid: int, timeout: float) -> str:
    deadline = time.monotonic() + timeout
    found_url: str | None = None
    registered_at: float | None = None
    while time.monotonic() < deadline:
        if log_path.exists():
            text = log_path.read_text(encoding="utf-8", errors="replace")
            if "provisioning failed with status 429" in text:
                raise RuntimeError(
                    "Cloudflare Quick Tunnel rate-limited (HTTP 429); wait ~1-2 minutes and retry"
                )
            if "failed to request quick Tunnel" in text:
                raise RuntimeError("Cloudflare Quick Tunnel provisioning failed")
            if found_url is None:
                match = URL_RE.search(text)
                if match:
                    found_url = match.group(0)
            if found_url is not None:
                if "precheck complete" in text:
                    return found_url
                if "Registered tunnel connection" in text:
                    if registered_at is None:
                        registered_at = time.monotonic()
                    elif time.monotonic() - registered_at >= 3.0:
                        return found_url
        if not is_pid_alive(tunnel_pid):
            raise RuntimeError("cloudflared exited before producing a tunnel URL")
        time.sleep(0.25)
    if found_url is not None:
        return found_url
    raise TimeoutError(f"Timed out after {timeout:.0f}s waiting for trycloudflare.com URL")


def probe_url(url: str, timeout: float, interval: float = 1.0) -> tuple[int | None, str | None]:
    deadline = time.monotonic() + timeout
    parsed = urllib.parse.urlsplit(url)
    opener = (
        urllib.request.build_opener(urllib.request.ProxyHandler({}))
        if parsed.hostname in LOOPBACK_HOSTS
        else urllib.request.build_opener()
    )
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "curl/8.0"})
    last_error: str | None = None
    while time.monotonic() < deadline:
        try:
            with opener.open(req, timeout=5) as resp:
                return int(resp.status), None
        except urllib.error.HTTPError as err:
            if 200 <= err.code < 500:
                return int(err.code), None
            last_error = f"HTTP {err.code}"
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            last_error = str(err)
        time.sleep(interval)
    return None, last_error


def cmd_start(args: argparse.Namespace) -> int:
    if args.spa and not args.dir:
        sys.stderr.write("error: --spa can only be used with --dir\n")
        return 2

    if args.local:
        preview_mode = "local"
    elif args.tunnel:
        preview_mode = "tunnel"
    else:
        preview_mode = detect_default_mode()

    server_pid: int | None = None
    server_log: Path | None = None
    target_desc: str

    if args.file:
        path = Path(args.file).expanduser().resolve()
        if not path.is_file():
            sys.stderr.write(f"error: file not found: {path}\n")
            return 2
        port = pick_free_port()
        local_url = f"http://127.0.0.1:{port}"
        default_name = slugify_name(path.stem)
        target_desc = f"file:{path}"
        serve_mode: tuple[str, str, int] | None = ("file", str(path), port)
    elif args.dir:
        path = Path(args.dir).expanduser().resolve()
        if not path.is_dir():
            sys.stderr.write(f"error: directory not found: {path}\n")
            return 2
        port = pick_free_port()
        local_url = f"http://127.0.0.1:{port}"
        default_name = slugify_name(path.name)
        target_desc = f"dir:{path}"
        serve_mode = ("dir", str(path), port)
    elif args.port is not None:
        if args.port < 1 or args.port > 65535:
            sys.stderr.write("error: --port must be between 1 and 65535\n")
            return 2
        local_url = f"http://127.0.0.1:{args.port}"
        default_name = f"port-{args.port}"
        target_desc = local_url
        serve_mode = None
    else:
        parsed = urllib.parse.urlsplit(args.url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            sys.stderr.write(f"error: invalid --url: {args.url}\n")
            return 2
        if parsed.hostname not in LOOPBACK_HOSTS and not args.allow_non_local:
            sys.stderr.write(
                f"error: refusing non-loopback target '{parsed.hostname}' without --allow-non-local\n"
            )
            return 2
        local_url = args.url
        default_name = slugify_name(f"{parsed.hostname}-{parsed.port or 80}")
        target_desc = local_url
        serve_mode = None

    cloudflared: str | None = None
    if preview_mode == "tunnel":
        cloudflared = shutil.which("cloudflared")
        if not cloudflared:
            sys.stderr.write("error: cloudflared not found in PATH\n")
            return 1

    ensure_dirs()
    sessions = prune_sessions(load_sessions())
    name = slugify_name(args.name) if args.name else default_name

    if name in sessions:
        prev = sessions.pop(name)
        terminate_pid(prev.get("tunnel_pid"))
        terminate_pid(prev.get("server_pid"))
        save_sessions(sessions)

    tunnel_log: Path | None = None
    tunnel_pid: int | None = None
    server_proc: subprocess.Popen[Any] | None = None
    tunnel_proc: subprocess.Popen[Any] | None = None
    try:
        local_status: int | None = None
        if serve_mode is not None:
            mode, target_str, port = serve_mode
            server_log = LOG_DIR / f"{name}.http.log"
            serve_cmd = [
                sys.executable,
                str(Path(__file__).resolve()),
                "_serve",
                "--mode",
                mode,
                "--target",
                target_str,
                "--port",
                str(port),
            ]
            if args.spa:
                serve_cmd.append("--spa")
            with server_log.open("wb") as log_fp:
                server_proc = subprocess.Popen(
                    serve_cmd,
                    stdin=subprocess.DEVNULL,
                    stdout=log_fp,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
            server_pid = server_proc.pid
            if not wait_for_tcp("127.0.0.1", port, timeout=5.0, proc=server_proc):
                raise RuntimeError(f"local static server failed to bind 127.0.0.1:{port}")
            local_status, local_err = probe_url(local_url, timeout=3.0, interval=0.2)
            if local_status is None:
                raise RuntimeError(f"local static server failed health check ({local_err})")

        if preview_mode == "local":
            if serve_mode is None:
                local_status, local_err = probe_url(
                    local_url,
                    timeout=min(float(args.timeout), 5.0),
                    interval=0.2,
                )
                if local_status is None:
                    raise RuntimeError(f"local target {local_url} is not reachable ({local_err})")
            final_url = local_url
            status_code = local_status
        else:
            assert cloudflared is not None
            tunnel_log = LOG_DIR / f"{name}.tunnel.log"
            if tunnel_log.exists():
                tunnel_log.unlink()
            with tunnel_log.open("wb") as log_fp:
                tunnel_proc = subprocess.Popen(
                    [cloudflared, "tunnel", "--no-autoupdate", "--url", local_url],
                    stdin=subprocess.DEVNULL,
                    stdout=log_fp,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
            tunnel_pid = tunnel_proc.pid
            final_url = wait_for_tunnel_url(tunnel_log, tunnel_pid, timeout=float(args.timeout))
            status_code, _ = probe_url(final_url, timeout=8.0, interval=1.5)

        record: dict[str, Any] = {
            "name": name,
            "mode": preview_mode,
            "url": final_url,
            "local_url": local_url,
            "target": target_desc,
            "spa": bool(args.spa),
            "http_status": status_code if status_code is not None else "pending-dns",
            "tunnel_pid": tunnel_pid,
            "server_pid": server_pid,
            "tunnel_log": str(tunnel_log) if tunnel_log else None,
            "server_log": str(server_log) if server_log else None,
            "started_at": int(time.time()),
        }
        sessions[name] = record
        save_sessions(sessions)

        opened: bool | None = None
        open_note: str | None = None
        if args.open:
            opened, open_note = open_in_browser(final_url)

        if args.json:
            payload = dict(record)
            if args.open:
                payload["opened"] = bool(opened)
                if open_note:
                    payload["open_note"] = open_note
            print(json.dumps(payload, indent=2, ensure_ascii=False))
        else:
            status_label = f"HTTP {status_code}" if status_code is not None else "registered (DNS propagating)"
            print(f"name:   {name}")
            print(f"mode:   {preview_mode}")
            print(f"url:    {final_url}")
            print(f"target: {target_desc} -> {local_url} ({status_label})")
            if args.open:
                print(f"open:   {'opened in local browser' if opened else open_note}")
        return 0
    except Exception as exc:
        terminate_pid(tunnel_pid)
        terminate_pid(server_pid)
        for proc in (tunnel_proc, server_proc):
            if proc is not None:
                try:
                    proc.wait(timeout=0.5)
                except subprocess.SubprocessError:
                    pass
        sys.stderr.write(f"error: {exc}\n")
        if server_log and server_log.exists():
            tail = server_log.read_text(encoding="utf-8", errors="replace").splitlines()[-15:]
            if tail:
                sys.stderr.write("--- http server log tail ---\n" + "\n".join(tail) + "\n")
        if tunnel_log and tunnel_log.exists():
            tail = tunnel_log.read_text(encoding="utf-8", errors="replace").splitlines()[-15:]
            if tail:
                sys.stderr.write("--- cloudflared log tail ---\n" + "\n".join(tail) + "\n")
        return 1


def cmd_list(args: argparse.Namespace) -> int:
    sessions = prune_sessions(load_sessions())
    if args.json:
        print(json.dumps(list(sessions.values()), indent=2, ensure_ascii=False))
        return 0
    if not sessions:
        print("No active previews.")
        return 0
    now = int(time.time())
    for name, meta in sessions.items():
        mode = session_mode(meta)
        age_min = max(0, (now - int(meta.get("started_at", now))) // 60)
        print(f"{name}  [{mode}]  {meta['url']}  ({meta['target']}, {age_min}m)")
    return 0


def cmd_stop(args: argparse.Namespace) -> int:
    sessions = prune_sessions(load_sessions())
    if args.all:
        names = list(sessions.keys())
    elif args.name:
        if args.name not in sessions:
            sys.stderr.write(f"error: preview '{args.name}' not found\n")
            return 1
        names = [args.name]
    else:
        sys.stderr.write("error: specify a preview name or --all\n")
        return 2

    for name in names:
        meta = sessions.pop(name)
        terminate_pid(meta.get("tunnel_pid"))
        terminate_pid(meta.get("server_pid"))
        print(f"stopped {name} ({meta.get('url', '')})")
    save_sessions(sessions)
    if not names:
        print("No active previews to stop.")
    return 0


def cmd_logs(args: argparse.Namespace) -> int:
    sessions = load_sessions()
    meta = sessions.get(args.name)
    if not meta:
        sys.stderr.write(f"error: preview '{args.name}' not found\n")
        return 1
    shown = False
    for label, key in (("tunnel", "tunnel_log"), ("http", "server_log")):
        path_str = meta.get(key)
        if not path_str:
            continue
        log_path = Path(path_str)
        if log_path.exists():
            lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-args.tail :]
            print(f"=== {label}: {log_path} ===")
            print("\n".join(lines))
            shown = True
    if not shown:
        print(f"No managed logs for preview '{args.name}' (mode: {session_mode(meta)}).")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="preview.py")
    sub = parser.add_subparsers(dest="command", required=True)

    p_start = sub.add_parser("start", help="Start a detached local or tunneled preview")
    src = p_start.add_mutually_exclusive_group(required=True)
    src.add_argument("--file", help="Single file to serve at /")
    src.add_argument("--dir", help="Static directory to serve")
    src.add_argument("--port", type=int, help="Existing local loopback port to preview")
    src.add_argument("--url", help="Existing local loopback URL to preview")
    mode_group = p_start.add_mutually_exclusive_group(required=False)
    mode_group.add_argument(
        "--local",
        action="store_true",
        help="Run local loopback preview only (no cloudflared tunnel)",
    )
    mode_group.add_argument(
        "--tunnel",
        action="store_true",
        help="Expose over HTTPS via cloudflared Quick Tunnel",
    )
    p_start.add_argument(
        "--open",
        action="store_true",
        help="Open the preview URL in the local desktop browser (skips cleanly on headless remote)",
    )
    p_start.add_argument("--name", help="Session name (replaces existing session with same name)")
    p_start.add_argument(
        "--spa",
        action="store_true",
        help="Enable SPA history fallback to index.html for extensionless routes (requires --dir)",
    )
    p_start.add_argument("--timeout", type=int, default=30, help="Startup timeout in seconds")
    p_start.add_argument("--allow-non-local", action="store_true", help="Allow non-loopback --url")
    p_start.add_argument("--json", action="store_true", help="Emit JSON output")
    p_start.set_defaults(func=cmd_start)

    p_list = sub.add_parser("list", help="List active previews")
    p_list.add_argument("--json", action="store_true", help="Emit JSON output")
    p_list.set_defaults(func=cmd_list)

    p_stop = sub.add_parser("stop", help="Stop one or all previews")
    p_stop.add_argument("name", nargs="?", help="Preview session name")
    p_stop.add_argument("--all", action="store_true", help="Stop all active previews")
    p_stop.set_defaults(func=cmd_stop)

    p_logs = sub.add_parser("logs", help="Show logs for a preview")
    p_logs.add_argument("name", help="Preview session name")
    p_logs.add_argument("--tail", type=int, default=60, help="Lines to show")
    p_logs.set_defaults(func=cmd_logs)

    p_serve = sub.add_parser("_serve")
    p_serve.add_argument("--mode", choices=("file", "dir"), required=True)
    p_serve.add_argument("--target", required=True)
    p_serve.add_argument("--port", type=int, required=True)
    p_serve.add_argument("--spa", action="store_true")
    p_serve.set_defaults(func=lambda a: (run_static_server(a.mode, a.target, a.port, spa=a.spa), 0)[1])

    return parser


def main() -> int:
    args = build_parser().parse_args()
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
