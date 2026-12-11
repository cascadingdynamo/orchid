#!/usr/bin/env bash
# The terminal baseline journey under tmux (#544 slice 1, design §7; docs/guide/testing-journeys.md).
#
# Starts `orchid supervise --no-discord` from this checkout in a private tmux server (its own -L
# socket, never your own tmux), types a line, presses Ctrl+C, and saves the pane at each step as
# NN-label.txt (text) and NN-label.ansi (with colours, `capture-pane -e`), plus the whole history.
# Linux and macOS. Everything Orchid and git keep goes in a temporary folder: HOME, XDG folders,
# CLAUDE_CONFIG_DIR, Orchid's state. Nothing reaches your real ~/.config/orchid, ~/.local/state,
# ~/.local/share or ~/.claude unless you pass --claude-config yourself.
#
# usage: scripts/journeys/tmux-capture.sh [--size COLSxROWS] [--out DIR] [--claude-config DIR] [--keep]
#   --size           terminal size (default 120x40)
#   --out            where the captures go (default ./journey-captures/tmux-<size>)
#   --claude-config  a Claude config folder holding a login, to run with the real model; without
#                    it the sandbox has no login and supervise stops at the login check (captured)
#   --keep           keep the temporary folder (the project, the ledger, supervise.log)
set -euo pipefail

size=120x40
out=""
claude_config=""
keep=0
while [ $# -gt 0 ]; do
  case "$1" in
    --size) size="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --claude-config) claude_config="$2"; shift 2 ;;
    --keep) keep=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
cols="${size%x*}"
rows="${size#*x}"
case "$cols$rows" in *[!0-9]*|"") echo "--size must be COLSxROWS, e.g. 80x24" >&2; exit 2 ;; esac
command -v tmux >/dev/null || { echo "tmux is not installed" >&2; exit 2; }

repo="$(cd "$(dirname "$0")/../.." && pwd)"
[ -f "$repo/dist/cli/main.js" ] || { echo "no dist/cli/main.js: run npm run compile first" >&2; exit 2; }
out="${out:-$PWD/journey-captures/tmux-$size}"
mkdir -p "$out"
# A short folder: sockets under it must fit the OS's limit.
sandbox="$(mktemp -d "${TMPDIR:-/tmp}/oj.XXXXXX")"
sock="orchid-journey-$$"
cleanup() {
  tmux -L "$sock" kill-server 2>/dev/null || true
  if [ "$keep" = 1 ]; then echo "kept: $sandbox"; else rm -rf "$sandbox"; fi
}
trap cleanup EXIT

home="$sandbox/home"
mkdir -p "$home" "$sandbox/config" "$sandbox/state" "$sandbox/data" "$sandbox/cache"
printf '[user]\n\tname = Journey Owner\n\temail = owner@example.invalid\n[init]\n\tdefaultBranch = main\n' > "$home/.gitconfig"
# The environment the CLI gets: an owner's shell, with every folder in the sandbox and no Orchid,
# API key, GitHub token, multiplexer or CI variable from this shell.
run_env=(env -i "PATH=$PATH" "HOME=$home" "USER=${USER:-owner}" "LANG=${LANG:-C.UTF-8}" "TERM=xterm-256color" "COLORTERM=truecolor"
  "XDG_CONFIG_HOME=$sandbox/config" "XDG_STATE_HOME=$sandbox/state" "XDG_DATA_HOME=$sandbox/data" "XDG_CACHE_HOME=$sandbox/cache"
  "CLAUDE_CONFIG_DIR=${claude_config:-$home/.claude}" "TMPDIR=$sandbox" "GIT_CONFIG_NOSYSTEM=1")

project="$sandbox/demo"
mkdir -p "$project"
(
  cd "$project"
  "${run_env[@]}" git init -q -b main
  printf '# demo\n\nA project for Orchid terminal journeys.\n' > README.md
  "${run_env[@]}" git add -A
  "${run_env[@]}" git commit -q -m "Initial commit"
  "${run_env[@]}" node "$repo/dist/cli/main.js" init > "$sandbox/init.txt"
)

step=0
capture() {
  step=$((step + 1))
  local name
  name="$(printf '%02d' "$step")-$1"
  tmux -L "$sock" capture-pane -t j -p > "$out/$name.txt"
  tmux -L "$sock" capture-pane -t j -p -e > "$out/$name.ansi"
  echo "captured $out/$name.txt"
}
# Waits until the pane shows text matching $1 (an extended regex) or its program has ended, for at most $2 seconds.
until_pane() {
  local deadline=$(( $(date +%s) + $2 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    tmux -L "$sock" capture-pane -t j -p -S - | grep -Eq "$1" && return 0
    [ "$(tmux -L "$sock" display-message -p -t j '#{pane_dead}')" = 1 ] && return 1
    sleep 0.2
  done
  return 1
}

# The pane stays after supervise ends, so its last screen can be captured.
tmux -L "$sock" -f /dev/null new-session -d -s j -x "$cols" -y "$rows" -c "$project" "${run_env[@]}" node "$repo/dist/cli/main.js" supervise --no-discord
tmux -L "$sock" set-option -t j remain-on-exit on >/dev/null

if until_pane 'supervising |exit [0-9]+' 90; then capture started; else capture start-timeout; fi
tmux -L "$sock" send-keys -t j "please add a README section" Enter
if until_pane 'received|queued|[Nn]ot sent|[Nn]ot taken' 5; then capture typed-acknowledged; else capture typed-no-answer; fi
tmux -L "$sock" send-keys -t j C-c
until_pane 'state: stopped|exit [0-9]+' 60 || true
capture stopped
tmux -L "$sock" capture-pane -t j -p -S - > "$out/transcript.txt"
tmux -L "$sock" capture-pane -t j -p -e -S - > "$out/transcript.ansi"
echo "transcript: $out/transcript.txt"
