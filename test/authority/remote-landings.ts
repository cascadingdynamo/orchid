/**
 * The remote rsync sources the #317 review found landing on protected names here once the hook skipped
 * them (DENY at 6374d328 on Linux, ASK in restricted mode after): each lands as its remote path's last
 * name (remote.ts remotePath), which every host refuses. Shared by remote-words.test.ts (this host's
 * path rules) and remote-words-win32.test.ts (Windows' path rules).
 */
export const REMOTE_LANDINGS = [
  "rsync -a rsync://h/m/.orchid .",
  "rsync -a rsync://h/m/.git .",
  "rsync -a rsync://h/m/.claude .",
  "rsync -a hh:x/.orchid .",
  "rsync -a host:.orchid .",
  "rsync -a host:.git .",
  "rsync -a host:.claude .",
  "rsync -a host::mod/.git .",
  "rsync -a user@[::1]:x/.orchid .",
];
