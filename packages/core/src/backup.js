"use strict";

const fsp = require("node:fs/promises");
const path = require("node:path");

const BACKUP_SUBDIR = "backups";

/**
 * Create a timestamp string for backup folder names (filesystem-safe).
 * @returns {string} e.g. 2026-03-01T12-00-00
 */
function backupTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

/**
 * Ensure backup directory exists and return the path for this operation.
 * @param {string} vaultDir - Vault root directory.
 * @param {string} kind - e.g. "push" or "pull".
 * @returns {Promise<string>} Path to backups/<kind>/<timestamp>/
 */
async function createBackupDir(vaultDir, kind) {
  const ts = backupTimestamp();
  const dir = path.join(vaultDir, BACKUP_SUBDIR, kind, ts);
  await fsp.mkdir(path.dirname(dir), { recursive: true });
  return fsp.mkdtemp(dir + "-");
}

/**
 * Write a backup of a vault entry (encrypted file copy) before push/pull.
 * @param {string} backupDir - Output directory from createBackupDir.
 * @param {string} entryName - Name of the entry.
 * @param {string} sourceFilePath - Full path to the .env.enc.json file.
 * @returns {Promise<string>} Path to the backup file.
 */
async function backupEntryFile(backupDir, entryName, sourceFilePath) {
  const base = path.basename(sourceFilePath);
  const dest = path.join(backupDir, base);
  await fsp.copyFile(sourceFilePath, dest);
  return dest;
}

/**
 * Write a snapshot of remote secret/variable keys (no values) for reference.
 * @param {string} backupDir - Output directory from createBackupDir.
 * @param {string} filename - e.g. remote-snapshot.json
 * @param {object} data - Serializable object (e.g. { keys: string[], provider, repo }).
 * @returns {Promise<string>} Path to the written file.
 */
async function backupSnapshot(backupDir, filename, data) {
  const dest = path.join(backupDir, filename);
  await fsp.writeFile(dest, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  return dest;
}

/**
 * Create a full backup before push: copy the vault entry being pushed.
 * @param {string} vaultDir - Vault root.
 * @param {string} entryFilePath - Full path to entry .env.enc.json.
 * @param {string} entryName - Entry name for logging.
 * @returns {Promise<{ backupDir: string, backupPath: string }>}
 */
async function backupBeforePush(vaultDir, entryFilePath, entryName) {
  const backupDir = await createBackupDir(vaultDir, "push");
  const backupPath = await backupEntryFile(backupDir, entryName, entryFilePath);
  return { backupDir, backupPath };
}

/**
 * Create a full backup before pull: optionally backup existing entry and/or remote snapshot.
 * @param {string} vaultDir - Vault root.
 * @param {string} [entryFilePath] - If we will overwrite an entry, its path to backup.
 * @param {string} [entryName] - Entry name.
 * @param {object} [remoteSnapshot] - Optional { keys, provider, repo } to save.
 * @returns {Promise<{ backupDir: string, backupPaths: string[] }>}
 */
async function backupBeforePull(vaultDir, entryFilePath, entryName, remoteSnapshot) {
  const backupDir = await createBackupDir(vaultDir, "pull");
  const backupPaths = [];

  if (entryFilePath) {
    const p = await backupEntryFile(backupDir, entryName || "entry", entryFilePath);
    backupPaths.push(p);
  }
  if (remoteSnapshot && typeof remoteSnapshot === "object") {
    const p = await backupSnapshot(backupDir, "remote-snapshot.json", remoteSnapshot);
    backupPaths.push(p);
  }

  return { backupDir, backupPaths };
}

module.exports = {
  BACKUP_SUBDIR,
  backupTimestamp,
  createBackupDir,
  backupEntryFile,
  backupSnapshot,
  backupBeforePush,
  backupBeforePull,
};
