# config.nu — cross-platform Nushell configuration managed by Kitto (macOS / Linux / Windows)
# Machine-specific / private overrides belong in autoload/99-local.nu (never synced).

$env.config = ($env.config | default {} | merge {
  show_banner: false
  use_kitty_protocol: true
  completions: {
    case_sensitive: false
    quick: true
    partial: true
  }
  history: {
    max_size: 20000
    sync_on_enter: true
    file_format: "sqlite"
  }
})

# Core aliases
alias nuconfig = config nu
alias nuenvconfig = config env
alias cls = clear
alias v = vim
alias lg = lazygit

# Git shortcuts (OMZ-compatible, cross-platform)
alias g = git
alias gst = git status -sb
alias gd = git diff
alias gds = git diff --staged
alias ga = git add
alias gaa = git add --all
alias gc = git commit
alias gcm = git commit -m
alias gca = git commit --amend
alias gp = git push
alias gpf = git push --force-with-lease
alias gl = git pull
alias gf = git fetch --prune
alias gco = git checkout
alias gsw = git switch
alias gswc = git switch -c
alias gb = git branch
alias glog = git lg
alias grb = git rebase
alias gsta = git stash push
alias gstp = git stash pop

# Modern file listing (keep Nushell built-in `ls` for structured tables; use `ll`/`la`/`lt` for eza)
def ll [...args: string] {
  if (which eza | is-not-empty) {
    ^eza -alh --icons=auto --git --group-directories-first ...$args
  } else {
    ls -la
  }
}

def la [...args: string] {
  if (which eza | is-not-empty) {
    ^eza -a --icons=auto --group-directories-first ...$args
  } else {
    ls -a
  }
}

def lt [...args: string] {
  if (which eza | is-not-empty) {
    ^eza --tree --level=2 --icons=auto --git-ignore ...$args
  } else {
    ls
  }
}

def catf [...args: string] {
  if (which bat | is-not-empty) {
    ^bat --paging=never ...$args
  } else {
    open ...$args
  }
}

# Package manager shortcuts
alias ncls = npm run clean:all
alias y = yarn
alias yi = yarn install
alias ys = yarn start
alias yb = yarn build
alias pp = pnpm
alias ppi = pnpm install
alias ppa = pnpm add
alias ppr = pnpm remove
alias pps = pnpm start
alias ppt = pnpm test
alias ppb = pnpm build
alias ppe = pnpm exec
alias nrs = nr start
alias nrc = nr commits

# Cross-platform clipboard helpers
def clip-copy [] {
  let content = $in
  let os = $nu.os-info.name
  if $os == "macos" {
    $content | ^pbcopy
  } else if $os == "windows" {
    $content | ^clip.exe
  } else if (which wl-copy | is-not-empty) {
    $content | ^wl-copy
  } else if (which xclip | is-not-empty) {
    $content | ^xclip -selection clipboard
  } else {
    error make { msg: "No clipboard tool found (pbcopy / wl-copy / xclip / clip.exe)" }
  }
}

def copyfile [file: path] {
  if not ($file | path exists) {
    error make { msg: $"File ($file) does not exist" }
  }
  open --raw $file | clip-copy
  print $"Contents of ($file) copied to clipboard."
}

def copypath [file?: path = "."] {
  let absolute_path = ($file | path expand)
  $absolute_path | clip-copy
  print $"($absolute_path) copied to clipboard."
}

# Yazi wrapper (cd on exit; uses --env to update PWD)
def --env yy [...args: string] {
  let tmp = (mktemp -t "yazi-cwd.XXXXXX")
  ^yazi ...$args --cwd-file $tmp
  let cwd = (open $tmp | str trim)
  rm -fp $tmp
  if $cwd != "" and $cwd != $env.PWD {
    cd $cwd
  }
}

# Archive current linked Git worktree safely via Kitto, cd back to main repo, optionally exit (-q/--exit)
def --env kdone [...args: string] {
  let do_exit = ($args | any { |a| $a == "-q" or $a == "--exit" })
  let extra = ($args | where { |a| $a != "-q" and $a != "--exit" })
  let wt = (do { ^git rev-parse --show-toplevel } | complete)
  if $wt.exit_code != 0 {
    error make { msg: "kdone: not inside a git repository." }
  }
  let wt_path = ($wt.stdout | str trim)
  let main_line = (^git worktree list --porcelain | lines | where { |l| $l | str starts-with "worktree " } | first)
  let main_repo = ($main_line | str replace "worktree " "" | str trim)
  if $main_repo == "" or $wt_path == $main_repo {
    error make { msg: $"kdone: already in primary worktree \(($wt_path)\); nothing to archive." }
  }
  let preview = (do { ^kitto worktree archive $wt_path ...$extra } | complete)
  if $preview.exit_code != 0 {
    print $preview.stdout
    print -e $preview.stderr
    error make { msg: "kdone: archive blocked." }
  }
  cd $main_repo
  ^kitto worktree archive $wt_path --apply ...$extra
  if $do_exit {
    exit 0
  }
}

def kwgc [...args: string] {
  ^kitto worktree gc --apply ...$args
}

# Regenerate cached tool integrations (run after upgrading starship/zoxide/atuin/mise)
def kitto-nu-refresh [] {
  let autoload_dir = ($nu.default-config-dir | path join "autoload")
  mkdir $autoload_dir
  if (which starship | is-not-empty) { ^starship init nu | save -f ($autoload_dir | path join "20-starship.nu") }
  if (which zoxide | is-not-empty) { ^zoxide init nushell | save -f ($autoload_dir | path join "21-zoxide.nu") }
  if (which atuin | is-not-empty) { ^atuin init nu --disable-up-arrow | save -f ($autoload_dir | path join "22-atuin.nu") }
  if (which mise | is-not-empty) { ^mise activate nu | str replace --all ' --no-infer' '' | save -f ($autoload_dir | path join "23-mise.nu") }
  print "Refreshed Nushell tool integrations. Restart nu to apply."
}
