/** Snapshots of agents' worktrees and branch tips in a repository agents cannot write (#80). */
export { BACKUP_FAILED, backupDir, backupNow, clonePlaces, currentTips, snapshotChanges, treeChanges, worktreeBranch, backupsConfig, DEFAULT_BACKUPS, refuseEmptySnapshot, failureCategory, failureText, FAILURE_CATEGORIES, WRITE_TREE_RETRIES, forgetGitCaches, latestSnapshot, latestSnapshots, pruneBackups, restoreFiles, restoreRef, savedTips, saveTips, snapshotKeys, snapshotWorktree, worktreeHead, worktreeKey, withBackupLease } from "./snapshot.js";
export { largeFiles } from "./large-files.js";
