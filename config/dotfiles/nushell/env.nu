# env.nu — cross-platform Nushell environment managed by Kitto (macOS / Linux / Windows)
use std/util "path add"

let home = $nu.home-dir
let os = $nu.os-info.name

# Editor
$env.EDITOR = "hx"
$env.VISUAL = "hx"

# Platform package managers & user bin paths (added only if present)
if $os == "macos" {
  if ("/opt/homebrew/sbin" | path exists) { path add "/opt/homebrew/sbin" }
  if ("/opt/homebrew/bin" | path exists) { path add "/opt/homebrew/bin" }
  if ("/usr/local/bin" | path exists) { path add "/usr/local/bin" }
} else if $os == "linux" {
  if ("/home/linuxbrew/.linuxbrew/bin" | path exists) { path add "/home/linuxbrew/.linuxbrew/bin" }
}

let cargo_bin = ($home | path join ".cargo" "bin")
if ($cargo_bin | path exists) { path add $cargo_bin }

let bun_root = ($home | path join ".bun")
if ($bun_root | path exists) {
  $env.BUN_INSTALL = $bun_root
  let bun_bin = ($bun_root | path join "bin")
  if ($bun_bin | path exists) { path add $bun_bin }
}

let vite_plus_bin = ($home | path join ".vite-plus" "bin")
if ($vite_plus_bin | path exists) { path add $vite_plus_bin }

if $os == "macos" {
  $env.PNPM_HOME = ($home | path join "Library" "pnpm")
} else if $os == "windows" {
  $env.PNPM_HOME = ($home | path join "AppData" "Local" "pnpm")
} else {
  $env.PNPM_HOME = ($home | path join ".local" "share" "pnpm")
}
let pnpm_bin = ($env.PNPM_HOME | path join "bin")
if ($pnpm_bin | path exists) { path add $pnpm_bin } else if ($env.PNPM_HOME | path exists) { path add $env.PNPM_HOME }

# Personal global commands win over version-scoped runtime CLIs
let local_bin = ($home | path join ".local" "bin")
if ($local_bin | path exists) { path add $local_bin }

# Remove legacy yarn / mise-shim paths before mise activates
let legacy_paths = [
  ($home | path join ".local" "share" "mise" "shims")
  ($home | path join ".yarn" "bin")
  ($home | path join ".config" "yarn" "global" "node_modules" ".bin")
]
$env.PATH = ($env.PATH | where {|p| $p not-in $legacy_paths } | uniq)

# Ensure autoload directory exists and bootstrap tool integrations once
let autoload_dir = ($nu.default-config-dir | path join "autoload")
if not ($autoload_dir | path exists) {
  mkdir $autoload_dir
}

let starship_file = ($autoload_dir | path join "20-starship.nu")
if (which starship | is-not-empty) and not ($starship_file | path exists) {
  ^starship init nu | save -f $starship_file
}

let zoxide_file = ($autoload_dir | path join "21-zoxide.nu")
if (which zoxide | is-not-empty) and not ($zoxide_file | path exists) {
  ^zoxide init nushell | save -f $zoxide_file
}

let atuin_file = ($autoload_dir | path join "22-atuin.nu")
if (which atuin | is-not-empty) and not ($atuin_file | path exists) {
  ^atuin init nu --disable-up-arrow | save -f $atuin_file
}

let mise_file = ($autoload_dir | path join "23-mise.nu")
if (which mise | is-not-empty) and not ($mise_file | path exists) {
  ^mise activate nu | str replace --all ' --no-infer' '' | save -f $mise_file
}
