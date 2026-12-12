import { chmodSync, closeSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { quote } from "../sandbox/sandbox.js";
/**
 * Orchid's `bwrap` (#629), first on a sandboxed session's PATH, so Claude Code's sandbox runtime
 * (sandbox-runtime, which finds bubblewrap on PATH: its `bwrapPath` setting is honoured only from
 * managed settings) runs this, and this runs the real bubblewrap.
 *
 * The runtime checks each path it hides when it builds the command, and bubblewrap mounts over it
 * when the command starts. A folder the plan hides that is gone in between (another session's
 * sandbox sockets in /tmp, removed when that session ends) made bubblewrap fail the whole command:
 * it cannot make a mount point under a read-only parent ("Can't create file ... Read-only file
 * system"). A mask over a path that no longer exists hides nothing, so at launch this drops such a
 * mount: only one whose path is gone AND whose nearest existing parent is in nothing the sandbox
 * writes, so the command could not make it either. Every other mount is passed on unchanged: masks
 * over paths that are there, and the runtime's placeholders for missing paths in written folders
 * (they stop a command creating a denied path). Arguments it does not know make it change nothing.
 * The mounts the runtime passes through a file (`--args <fd>`) are filtered the same way.
 */
const MARKER = "# Orchid's bwrap (#629)";
/** Whether `file` is an Orchid bwrap (this project's or another's), never the real bubblewrap. */
export function isBwrapShim(file) {
    try {
        const fd = openSync(file, "r");
        try {
            const head = Buffer.alloc(256);
            return head.subarray(0, readSync(fd, head, 0, 256, 0)).toString("latin1").includes(MARKER);
        }
        finally {
            closeSync(fd);
        }
    }
    catch {
        return false;
    }
}
export function bwrapShimScript(realBwrap) {
    return `#!/usr/bin/env bash
${MARKER}: drops a mount over a path that vanished after the sandbox runtime built it,
# where bubblewrap could not make its mount point; everything else goes to the real bubblewrap as is.
real=${quote(realBwrap)}
# Never itself: a real bwrap that is this file would run it again and again.
if [[ $(realpath -- "$real" 2>/dev/null) == "$(realpath -- "$0" 2>/dev/null)" ]]; then
  echo "Orchid's bwrap: $real is this wrapper, not bubblewrap" >&2
  exit 1
fi
gone() { [[ ! -e $1 && ! -L $1 ]]; }
above() { local p=$1; while gone "$p" && [[ $p != / ]]; do p=$(dirname -- "$p"); done; printf '%s' "$p"; }
# What the sandbox writes, from every mount at once (order aside): a folder counted that is not is safe,
# it only keeps a mount; one missed would drop a placeholder.
writable=()
collect() {
  local -n c_=$1
  local i=0 n=\${#c_[@]}
  while (( i < n )); do
    case \${c_[i]} in
      --bind|--bind-try|--dev-bind|--dev-bind-try) writable+=("\${c_[i+2]}"); ((i += 3)) ;;
      --tmpfs|--dir) writable+=("\${c_[i+1]}"); ((i += 2)) ;;
      *) ((i += 1)) ;;
    esac
  done
}
covered() { local a=$1 w; for w in "\${writable[@]}"; do [[ $w == / || $a == "$w" || $a == "$w"/* ]] && return 0; done; return 1; }
skip() { gone "$1" && ! covered "$(above "$1")"; }
# filter IN OUT: 0 when IN is all options, 2 when it reached the command (appended as is), 1 on anything unknown.
filter() {
  local -n in_=$1 out_=$2
  local i=0 n=\${#in_[@]} op
  while (( i < n )); do
    op=\${in_[i]}
    case $op in
      --) out_+=("\${in_[@]:i}"); return 2 ;;
      --tmpfs) (( i + 1 < n )) || return 1
        skip "\${in_[i+1]}" || out_+=("$op" "\${in_[i+1]}"); ((i += 2)) ;;
      --ro-bind|--ro-bind-try) (( i + 2 < n )) || return 1
        skip "\${in_[i+2]}" || out_+=("\${in_[@]:i:3}"); ((i += 3)) ;;
      --bind|--bind-try|--dev-bind|--dev-bind-try|--setenv|--symlink|--chmod) (( i + 2 < n )) || return 1
        out_+=("\${in_[@]:i:3}"); ((i += 3)) ;;
      --args|--unsetenv|--proc|--dev|--dir|--remount-ro|--cap-add|--cap-drop|--chdir|--uid|--gid|--hostname|--info-fd|--json-status-fd|--block-fd|--sync-fd|--seccomp|--argv0|--lock-file)
        (( i + 1 < n )) || return 1
        out_+=("\${in_[@]:i:2}"); ((i += 2)) ;;
      --unshare-user|--unshare-user-try|--unshare-ipc|--unshare-pid|--unshare-net|--unshare-uts|--unshare-cgroup|--unshare-cgroup-try|--unshare-all|--share-net|--die-with-parent|--new-session|--as-pid-1|--clearenv|--disable-userns|--assert-userns-disabled|--version|--help)
        out_+=("$op"); ((i += 1)) ;;
      --*) return 1 ;;
      *) out_+=("\${in_[@]:i}"); return 2 ;;
    esac
  done
  return 0
}
given=("$@")
# The runtime's mounts passed through a file: bwrap's --args <fd> (one, before the command).
fd=""
for ((k = 0; k < \${#given[@]}; k++)); do
  [[ \${given[k]} == -- ]] && break
  [[ \${given[k]} == --args ]] && { fd=\${given[k+1]}; break; }
done
from=()
if [[ -n $fd ]]; then
  [[ $fd =~ ^[0-9]+$ ]] || exec "$real" "$@"
  mapfile -d '' -u "$fd" from
fi
collect given
collect from
args=()
kept=()
filter given args; inline=$?
if [[ -n $fd ]]; then
  filter from kept; [[ $? == 0 ]] || { kept=("\${from[@]}"); inline=1; }
  # Through a pipe, as the runtime passes them: never a file, which a sandboxed process could rewrite.
  emit() { (( \${#kept[@]} )) && printf '%s\\0' "\${kept[@]}"; }
  eval "exec $fd< <(emit)"
fi
# Anything unknown: the real bubblewrap gets exactly what was given (the file's mounts as they were).
[[ $inline == 1 ]] && exec "$real" "$@"
exec "$real" "\${args[@]}"
`;
}
/** Write Orchid's `bwrap` into `dir` (a folder no agent writes), for the real one at `realBwrap`. */
export function writeBwrapShim(dir, realBwrap) {
    // The real one resolved, so the wrapper never runs itself or another Orchid bwrap.
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "bwrap");
    const target = realpathSync(realBwrap);
    if (target === path.join(realpathSync(dir), "bwrap") || isBwrapShim(target))
        throw new Error(`${realBwrap} is an Orchid bwrap, not bubblewrap`);
    writeFileSync(file, bwrapShimScript(realBwrap));
    chmodSync(file, 0o755);
    return file;
}
