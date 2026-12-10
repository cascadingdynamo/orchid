/**
 * Orchid's own folder in a project: the ledger, backup.git, run files, plans. It is never project
 * work, so nothing Orchid captures or compares from a checkout takes it, whatever the project's
 * .gitignore says (#457: a backup that trusted .gitignore copied backup.git into itself).
 */
export const ORCHID_DIR = ".orchid";

/** The git pathspec that leaves Orchid's own folder out of a read (status, ls-files), beside `:(top)`. */
export const EXCLUDE_ORCHID = `:(top,exclude,literal)${ORCHID_DIR}`;

/**
 * The ignore line for a git dir Orchid owns (its info/exclude). `git add` cannot take EXCLUDE_ORCHID:
 * it fails when an excluding pathspec names a path the project's .gitignore already ignores.
 */
export const IGNORE_ORCHID = `/${ORCHID_DIR}/`;

/** Whether a checkout-relative path (git's `/` form) is in Orchid's own folder. */
export const inOrchidDir = (file: string): boolean => file === ORCHID_DIR || file.startsWith(`${ORCHID_DIR}/`);
