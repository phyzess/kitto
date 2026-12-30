#!/usr/bin/env python3
"""Unit and local integration tests for remote-preview/scripts/preview.py."""

from __future__ import annotations

import http.server
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parent / "preview.py"
SPEC = importlib.util.spec_from_file_location("remote_preview", SCRIPT_PATH)
assert SPEC and SPEC.loader
preview = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(preview)

NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class PreviewScriptTests(unittest.TestCase):
    def test_slugify_name(self) -> None:
        self.assertEqual(preview.slugify_name("Oodon Loading Demo.html"), "oodon-loading-demo-html")
        self.assertEqual(preview.slugify_name("  ---  ")[:8], "preview-")

    def test_reusable_http_server_bind_skips_getfqdn(self) -> None:
        with mock.patch("socket.getfqdn", side_effect=AssertionError("must not call getfqdn")):
            with preview._ReusableHTTPServer(("127.0.0.1", 0), http.server.SimpleHTTPRequestHandler) as httpd:
                self.assertEqual(httpd.server_name, "127.0.0.1")
                self.assertGreater(httpd.server_port, 0)

    def test_is_zombie_via_ps_detects_unreaped_child(self) -> None:
        proc = subprocess.Popen(
            [sys.executable, "-c", "pass"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline and preview.is_pid_alive(proc.pid):
                time.sleep(0.05)
            self.assertFalse(preview.is_pid_alive(proc.pid))
            ps_result = preview._is_zombie_via_ps(proc.pid)
            if ps_result is not None:
                self.assertTrue(ps_result)
        finally:
            proc.wait(timeout=2)

    def test_detect_default_mode_across_environments(self) -> None:
        # Local macOS desktop -> local
        self.assertEqual(
            preview.detect_default_mode(env={}, platform="darwin", dockerenv_exists=False),
            "local",
        )
        # macOS over SSH -> tunnel
        for ssh_var in ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"):
            self.assertEqual(
                preview.detect_default_mode(
                    env={ssh_var: "1"}, platform="darwin", dockerenv_exists=False
                ),
                "tunnel",
                ssh_var,
            )
        # Linux desktop with X11 or Wayland -> local
        self.assertEqual(
            preview.detect_default_mode(
                env={"DISPLAY": ":0"}, platform="linux", dockerenv_exists=False
            ),
            "local",
        )
        self.assertEqual(
            preview.detect_default_mode(
                env={"WAYLAND_DISPLAY": "wayland-0"}, platform="linux", dockerenv_exists=False
            ),
            "local",
        )
        # Linux headless (no display) -> tunnel
        self.assertEqual(
            preview.detect_default_mode(env={}, platform="linux", dockerenv_exists=False),
            "tunnel",
        )
        # Linux desktop over SSH -> tunnel
        self.assertEqual(
            preview.detect_default_mode(
                env={"DISPLAY": ":0", "SSH_CONNECTION": "10.0.0.1 1234 10.0.0.2 22"},
                platform="linux",
                dockerenv_exists=False,
            ),
            "tunnel",
        )
        # Docker / container -> tunnel
        self.assertEqual(
            preview.detect_default_mode(
                env={"DISPLAY": ":0"}, platform="linux", dockerenv_exists=True
            ),
            "tunnel",
        )
        self.assertEqual(
            preview.detect_default_mode(
                env={"container": "podman"}, platform="darwin", dockerenv_exists=False
            ),
            "tunnel",
        )

    def test_resolve_browser_open_cmd_and_open_in_browser(self) -> None:
        url = "http://127.0.0.1:41234"
        # macOS local
        cmd, reason = preview.resolve_browser_open_cmd(
            url, env={}, platform="darwin", which=lambda name: f"/usr/bin/{name}"
        )
        self.assertEqual(cmd, ["/usr/bin/open", url])
        self.assertIsNone(reason)

        # Linux desktop (X11 & Wayland)
        cmd, reason = preview.resolve_browser_open_cmd(
            url, env={"DISPLAY": ":0"}, platform="linux", which=lambda name: f"/usr/bin/{name}"
        )
        self.assertEqual(cmd, ["/usr/bin/xdg-open", url])
        self.assertIsNone(reason)

        cmd, reason = preview.resolve_browser_open_cmd(
            url,
            env={"WAYLAND_DISPLAY": "wayland-0"},
            platform="linux",
            which=lambda name: f"/usr/bin/{name}",
        )
        self.assertEqual(cmd, ["/usr/bin/xdg-open", url])
        self.assertIsNone(reason)

        # Remote SSH skips gracefully
        cmd, reason = preview.resolve_browser_open_cmd(
            url,
            env={"SSH_CONNECTION": "1 2 3 4"},
            platform="darwin",
            which=lambda name: f"/usr/bin/{name}",
        )
        self.assertIsNone(cmd)
        self.assertIn("SSH", reason or "")

        # Linux headless skips gracefully
        cmd, reason = preview.resolve_browser_open_cmd(
            url, env={}, platform="linux", which=lambda name: f"/usr/bin/{name}"
        )
        self.assertIsNone(cmd)
        self.assertIn("headless", reason or "")

        # Missing binary skips gracefully
        cmd, reason = preview.resolve_browser_open_cmd(
            url, env={"DISPLAY": ":0"}, platform="linux", which=lambda _name: None
        )
        self.assertIsNone(cmd)
        self.assertIn("xdg-open", reason or "")

        # open_in_browser invokes popen when desktop available
        launched: list[list[str]] = []

        def fake_popen(popen_cmd: list[str], **_kwargs: Any) -> None:
            launched.append(popen_cmd)

        opened, note = preview.open_in_browser(
            url,
            env={},
            platform="darwin",
            which=lambda name: f"/usr/bin/{name}",
            popen=fake_popen,
        )
        self.assertTrue(opened)
        self.assertIsNone(note)
        self.assertEqual(launched, [["/usr/bin/open", url]])

        # open_in_browser does not invoke popen on headless
        launched.clear()
        opened, note = preview.open_in_browser(
            url,
            env={},
            platform="linux",
            which=lambda name: f"/usr/bin/{name}",
            popen=fake_popen,
        )
        self.assertFalse(opened)
        self.assertIn("headless", note or "")
        self.assertEqual(launched, [])

    def test_mutually_exclusive_local_and_tunnel_flags(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            html = Path(tmp) / "demo.html"
            html.write_text("<h1>hi</h1>", encoding="utf-8")
            res = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "start", "--file", str(html), "--local", "--tunnel"],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 2)
            self.assertIn("not allowed with argument", res.stderr)

    def test_wait_for_tunnel_url_detects_429_immediately(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "tunnel.log"
            log.write_text("quick tunnel provisioning failed with status 429\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "rate-limited"):
                preview.wait_for_tunnel_url(log, os.getpid(), timeout=5.0)

    def test_wait_for_tunnel_url_returns_on_precheck_complete(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "tunnel.log"
            log.write_text(
                "https://alpha-beta-gamma.trycloudflare.com\nprecheck complete\n",
                encoding="utf-8",
            )
            url = preview.wait_for_tunnel_url(log, os.getpid(), timeout=5.0)
            self.assertEqual(url, "https://alpha-beta-gamma.trycloudflare.com")

    def test_single_file_server_reflects_live_edits_with_no_store(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            html = Path(tmp) / "demo.html"
            html.write_text("<h1>v1</h1>", encoding="utf-8")
            stderr_log = Path(tmp) / "serve.log"
            port = preview.pick_free_port()
            with stderr_log.open("wb") as log_fp:
                proc = subprocess.Popen(
                    [
                        sys.executable,
                        str(SCRIPT_PATH),
                        "_serve",
                        "--mode",
                        "file",
                        "--target",
                        str(html),
                        "--port",
                        str(port),
                    ],
                    stdin=subprocess.DEVNULL,
                    stdout=log_fp,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
            try:
                self.assertTrue(
                    preview.wait_for_tcp("127.0.0.1", port, timeout=5.0, proc=proc),
                    stderr_log.read_text(encoding="utf-8", errors="replace"),
                )
                with NO_PROXY_OPENER.open(f"http://127.0.0.1:{port}/", timeout=3) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn("no-store", resp.headers.get("Cache-Control", ""))
                    self.assertEqual(resp.read().decode("utf-8"), "<h1>v1</h1>")

                html.write_text("<h1>v2</h1>", encoding="utf-8")
                with NO_PROXY_OPENER.open(f"http://127.0.0.1:{port}/", timeout=3) as resp:
                    self.assertEqual(resp.read().decode("utf-8"), "<h1>v2</h1>")
            finally:
                preview.terminate_pid(proc.pid)
                proc.wait(timeout=2)
                self.assertFalse(preview.is_pid_alive(proc.pid))

    def test_rejects_non_loopback_url_without_flag(self) -> None:
        res = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), "start", "--url", "http://192.168.1.10:3000", "--local"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res.returncode, 2)
        self.assertIn("refusing non-loopback target", res.stderr)

    def test_spa_flag_rejected_without_dir(self) -> None:
        res = subprocess.run(
            [sys.executable, str(SCRIPT_PATH), "start", "--port", "5173", "--spa", "--local"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res.returncode, 2)
        self.assertIn("--spa can only be used with --dir", res.stderr)

    def test_tunnel_mode_requires_cloudflared_in_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            html = Path(tmp) / "demo.html"
            html.write_text("<h1>hi</h1>", encoding="utf-8")
            empty_bin = Path(tmp) / "empty-bin"
            empty_bin.mkdir()
            env = {
                **os.environ,
                "PATH": str(empty_bin),
                "REMOTE_PREVIEW_STATE_DIR": str(Path(tmp) / "state"),
            }
            res = subprocess.run(
                [sys.executable, str(SCRIPT_PATH), "start", "--file", str(html), "--tunnel"],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(res.returncode, 1)
            self.assertIn("cloudflared not found in PATH", res.stderr)

    def test_local_mode_file_lifecycle_without_cloudflared(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            html = Path(tmp) / "proto.html"
            html.write_text("<h1>local-v1</h1>", encoding="utf-8")
            empty_bin = Path(tmp) / "empty-bin"
            empty_bin.mkdir()
            state_dir = Path(tmp) / "state"
            env = {
                **os.environ,
                "PATH": str(empty_bin),
                "REMOTE_PREVIEW_STATE_DIR": str(state_dir),
            }
            server_pid: int | None = None
            try:
                start = subprocess.run(
                    [
                        sys.executable,
                        str(SCRIPT_PATH),
                        "start",
                        "--file",
                        str(html),
                        "--local",
                        "--name",
                        "local-proto",
                        "--json",
                    ],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(start.returncode, 0, start.stdout + start.stderr)
                record = json.loads(start.stdout)
                self.assertEqual(record["name"], "local-proto")
                self.assertEqual(record["mode"], "local")
                self.assertEqual(record["url"], record["local_url"])
                self.assertTrue(record["url"].startswith("http://127.0.0.1:"))
                self.assertIsNone(record["tunnel_pid"])
                self.assertIsNone(record["tunnel_log"])
                self.assertEqual(record["http_status"], 200)
                server_pid = int(record["server_pid"])
                self.assertTrue(preview.is_pid_alive(server_pid))

                with NO_PROXY_OPENER.open(record["url"], timeout=3) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn("no-store", resp.headers.get("Cache-Control", ""))
                    self.assertEqual(resp.read().decode("utf-8"), "<h1>local-v1</h1>")

                listed_json = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), "list", "--json"],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(listed_json.returncode, 0)
                items = json.loads(listed_json.stdout)
                self.assertEqual(len(items), 1)
                self.assertEqual(items[0]["name"], "local-proto")
                self.assertEqual(items[0]["mode"], "local")

                listed_text = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), "list"],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(listed_text.returncode, 0)
                self.assertIn("[local]", listed_text.stdout)
                self.assertIn("local-proto", listed_text.stdout)

                logs = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), "logs", "local-proto"],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(logs.returncode, 0)
                self.assertIn("=== http:", logs.stdout)
                self.assertNotIn("=== tunnel:", logs.stdout)

                stop = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), "stop", "local-proto"],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(stop.returncode, 0, stop.stdout + stop.stderr)
                self.assertIn("stopped local-proto", stop.stdout)
                self.assertFalse(preview.is_pid_alive(server_pid))
                server_pid = None

                after_stop = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), "list", "--json"],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(json.loads(after_stop.stdout), [])
            finally:
                preview.terminate_pid(server_pid)

    def test_local_mode_spa_and_open_skips_gracefully_in_ssh(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "dist"
            (root / "assets").mkdir(parents=True)
            (root / "index.html").write_text("<!doctype html><div id='app'>SPA</div>", encoding="utf-8")
            (root / "assets" / "app.js").write_text("console.log('spa');", encoding="utf-8")
            state_dir = Path(tmp) / "state"
            env = {
                **os.environ,
                "REMOTE_PREVIEW_STATE_DIR": str(state_dir),
                "SSH_CONNECTION": "10.0.0.1 54321 10.0.0.2 22",
            }
            server_pid: int | None = None
            try:
                start = subprocess.run(
                    [
                        sys.executable,
                        str(SCRIPT_PATH),
                        "start",
                        "--dir",
                        str(root),
                        "--spa",
                        "--local",
                        "--open",
                        "--name",
                        "spa-local",
                        "--json",
                    ],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(start.returncode, 0, start.stdout + start.stderr)
                record = json.loads(start.stdout)
                server_pid = int(record["server_pid"])
                self.assertEqual(record["mode"], "local")
                self.assertTrue(record["spa"])
                self.assertFalse(record["opened"])
                self.assertIn("SSH", record["open_note"])

                base = record["url"]
                with NO_PROXY_OPENER.open(f"{base}/assets/app.js", timeout=3) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(resp.read().decode("utf-8"), "console.log('spa');")
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    NO_PROXY_OPENER.open(f"{base}/assets/missing.js", timeout=3)
                self.assertEqual(ctx.exception.code, 404)
                ctx.exception.close()
                with NO_PROXY_OPENER.open(f"{base}/settings/capabilities?tab=all", timeout=3) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn("no-store", resp.headers.get("Cache-Control", ""))
                    self.assertIn("<div id='app'>SPA</div>", resp.read().decode("utf-8"))

                stop = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), "stop", "spa-local"],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(stop.returncode, 0)
                server_pid = None
            finally:
                preview.terminate_pid(server_pid)

    def test_local_mode_existing_port_registers_and_stop_preserves_server(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            html = Path(tmp) / "dev.html"
            html.write_text("<h1>dev-server</h1>", encoding="utf-8")
            port = preview.pick_free_port()
            state_dir = Path(tmp) / "state"
            env = {**os.environ, "REMOTE_PREVIEW_STATE_DIR": str(state_dir)}

            stderr_log = Path(tmp) / "serve.log"
            with stderr_log.open("wb") as log_fp:
                dev_proc = subprocess.Popen(
                    [
                        sys.executable,
                        str(SCRIPT_PATH),
                        "_serve",
                        "--mode",
                        "file",
                        "--target",
                        str(html),
                        "--port",
                        str(port),
                    ],
                    stdin=subprocess.DEVNULL,
                    stdout=log_fp,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
            try:
                self.assertTrue(
                    preview.wait_for_tcp("127.0.0.1", port, timeout=5.0, proc=dev_proc),
                    stderr_log.read_text(encoding="utf-8", errors="replace"),
                )
                start = subprocess.run(
                    [
                        sys.executable,
                        str(SCRIPT_PATH),
                        "start",
                        "--port",
                        str(port),
                        "--local",
                        "--name",
                        "ext-dev",
                        "--json",
                    ],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(start.returncode, 0, start.stdout + start.stderr)
                record = json.loads(start.stdout)
                self.assertEqual(record["mode"], "local")
                self.assertEqual(record["url"], f"http://127.0.0.1:{port}")
                self.assertIsNone(record["server_pid"])
                self.assertIsNone(record["tunnel_pid"])
                self.assertEqual(record["http_status"], 200)

                listed = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), "list", "--json"],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(len(json.loads(listed.stdout)), 1)

                logs = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), "logs", "ext-dev"],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(logs.returncode, 0)
                self.assertIn("No managed logs", logs.stdout)

                stop = subprocess.run(
                    [sys.executable, str(SCRIPT_PATH), "stop", "ext-dev"],
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(stop.returncode, 0)
                # External dev server must still be alive after stop
                self.assertTrue(preview.is_pid_alive(dev_proc.pid))
            finally:
                preview.terminate_pid(dev_proc.pid)
                dev_proc.wait(timeout=2)

            # Unreachable port fails cleanly in --local mode
            dead_port = preview.pick_free_port()
            fail = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT_PATH),
                    "start",
                    "--port",
                    str(dead_port),
                    "--local",
                    "--timeout",
                    "1",
                ],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertEqual(fail.returncode, 1)
            self.assertIn("not reachable", fail.stderr)

    def test_spa_dir_server_serves_assets_404s_missing_extensions_and_falls_back_routes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "index.html").write_text("<!doctype html><div id='app'>SPA</div>", encoding="utf-8")
            assets = root / "assets"
            assets.mkdir()
            (assets / "app.js").write_text("console.log('ok');", encoding="utf-8")

            stderr_log = Path(tmp) / "serve.log"
            port = preview.pick_free_port()
            with stderr_log.open("wb") as log_fp:
                proc = subprocess.Popen(
                    [
                        sys.executable,
                        str(SCRIPT_PATH),
                        "_serve",
                        "--mode",
                        "dir",
                        "--target",
                        str(root),
                        "--port",
                        str(port),
                        "--spa",
                    ],
                    stdin=subprocess.DEVNULL,
                    stdout=log_fp,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
            try:
                self.assertTrue(
                    preview.wait_for_tcp("127.0.0.1", port, timeout=5.0, proc=proc),
                    stderr_log.read_text(encoding="utf-8", errors="replace"),
                )

                # Existing static asset -> 200 with real content and no-store
                with NO_PROXY_OPENER.open(f"http://127.0.0.1:{port}/assets/app.js", timeout=3) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn("no-store", resp.headers.get("Cache-Control", ""))
                    self.assertEqual(resp.read().decode("utf-8"), "console.log('ok');")

                # Missing paths with file extensions -> 404 (not index.html)
                for missing in ("/assets/missing.js", "/missing.css", "/icon.svg", "/font.woff2", "/app.js.map"):
                    with self.assertRaises(urllib.error.HTTPError) as ctx:
                        NO_PROXY_OPENER.open(f"http://127.0.0.1:{port}{missing}", timeout=3)
                    self.assertEqual(ctx.exception.code, 404, missing)
                    ctx.exception.close()

                # Extensionless client-side SPA route -> 200 index.html with no-store (GET & HEAD)
                with NO_PROXY_OPENER.open(
                    f"http://127.0.0.1:{port}/settings/capabilities?tab=general", timeout=3
                ) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn("no-store", resp.headers.get("Cache-Control", ""))
                    self.assertIn("<div id='app'>SPA</div>", resp.read().decode("utf-8"))

                head_req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/settings/capabilities", method="HEAD"
                )
                with NO_PROXY_OPENER.open(head_req, timeout=3) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn("no-store", resp.headers.get("Cache-Control", ""))
            finally:
                preview.terminate_pid(proc.pid)
                proc.wait(timeout=2)
                self.assertFalse(preview.is_pid_alive(proc.pid))


if __name__ == "__main__":
    unittest.main()
