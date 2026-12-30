---
name: remote-preview
description: Preview a local HTML file, static/SPA build directory, or dev server via local loopback (macOS/Linux desktop) or HTTPS Cloudflare Quick Tunnel (remote Linux server or cross-device iPad/phone). Use for UI prototypes, built SPA verification, or managing active preview sessions.
---

# remote-preview

Starts, inspects, and stops detached previews for single HTML files, static/SPA directories, and existing local dev servers across **local macOS/Linux desktop** and **remote Linux server / cross-device** environments. Use the bundled script instead of ad-hoc `http.server` / `cloudflared` shell commands.

## Modes (Auto-Detected by Default)

When neither `--local` nor `--tunnel` is passed to `start`:

- **Local desktop** (macOS without SSH, or Linux desktop with `DISPLAY`/`WAYLAND_DISPLAY` and no SSH) → defaults to **`--local`**: binds `127.0.0.1:<port>` with zero external exposure, instant startup, and no `cloudflared` required. Add `--open` to open the URL in the local browser (`open` on macOS, `xdg-open` on Linux).
- **Remote / headless** (`SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY`, `/.dockerenv`, `container` env, or headless Linux without display) → defaults to **`--tunnel`**: exposes over `https://*.trycloudflare.com` via `cloudflared` Quick Tunnel.
- **Cross-device from Mac** (e.g. preview on iPad/phone from a local Mac) → pass **`--tunnel`** explicitly.

## Commands

```sh
# Local Mac / desktop: single HTML prototype (auto-detects --local, opens local browser)
python3 ~/.agents/skills/remote-preview/scripts/preview.py start --file <PATH> --local --open [--name <NAME>]

# Remote server or Mac -> iPad/phone: single HTML prototype over HTTPS tunnel
python3 ~/.agents/skills/remote-preview/scripts/preview.py start --file <PATH> --tunnel [--name <NAME>]

# Built SPA directory (works with auto-detect, --local --open, or --tunnel)
python3 ~/.agents/skills/remote-preview/scripts/preview.py start --dir <DIST_DIR> --spa [--local|--tunnel] [--open] [--name <NAME>]

# Existing local dev server (e.g. Vite on 5173): verifies loopback in --local or exposes via --tunnel
python3 ~/.agents/skills/remote-preview/scripts/preview.py start --port <PORT> [--local|--tunnel] [--open] [--name <NAME>]
python3 ~/.agents/skills/remote-preview/scripts/preview.py start --url http://127.0.0.1:<PORT> [--local|--tunnel] [--open] [--name <NAME>]

# List active previews (both local and tunnel; prunes dead sessions automatically)
python3 ~/.agents/skills/remote-preview/scripts/preview.py list [--json]

# Stop one or all previews
python3 ~/.agents/skills/remote-preview/scripts/preview.py stop <NAME>
python3 ~/.agents/skills/remote-preview/scripts/preview.py stop --all

# Inspect tunnel/server logs on failure
python3 ~/.agents/skills/remote-preview/scripts/preview.py logs <NAME> [--tail 60]
```

## Workflow

1. Run `start` with `--file`, `--dir` (plus `--spa` for client-side routed SPAs), or `--port`/`--url`.
   - In **`--local`** mode: allocates a free `127.0.0.1` port (for `--file`/`--dir`) or verifies the existing `--port`/`--url`, registers the session, and optionally opens it locally with `--open` (skips cleanly with a note on headless remote hosts).
   - In **`--tunnel`** mode: starts the loopback server (if needed) + `cloudflared` Quick Tunnel, waits for `https://*.trycloudflare.com`, and probes HTTP readiness before returning.
2. Report the returned URL, mode (`local` or `tunnel`), and session `<NAME>` to the user.
3. When review finishes, run `stop <NAME>` (or `stop --all`). Stopping a `--port`/`--url` preview stops only the tunnel/registration and leaves the user's own dev server running.

## Guardrails

- Static servers bind strictly to `127.0.0.1` with `Cache-Control: no-store, must-revalidate` and reflect live edits to `--file` on reload.
- With `--dir <DIR> --spa`, existing static files are served normally, missing paths with file extensions (`.js`, `.css`, `.png`, `.svg`, `.woff2`, `.wasm`, `.json`, `.map`, etc.) return `404`, and extensionless client-side routes (e.g. `/settings/capabilities`) fall back to `index.html` with `Cache-Control: no-store` for both `GET` and `HEAD`.
- Only loopback targets (`127.0.0.1`, `localhost`, `[::1]`) are accepted by default; never expose internal services with secrets or private data over a public quick tunnel.
- Quick tunnels are ephemeral and unauthenticated; stop previews once review is done.
