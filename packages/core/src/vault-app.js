"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const {
  PASS_ENV_ARG,
  TOTP_ENV_ARG,
  PBKDF2_ITERATIONS,
  DEK_BYTES,
  SALT_BYTES,
  TOTP_DIGITS,
  TOTP_PERIOD_SECONDS,
  DEFAULT_UNLOCK_TTL_SECONDS,
  PAYLOAD_VERSION,
  VAULT_ENV_VAR,
  DEFAULT_VAULT,
} = require("./constants");
const { createConfigApi } = require("./config");
const cred = require("./credentials");
const { sanitizeEntryName, findByName, filterEntries, formatEntryLine } = require("./entries");
const {
  deriveKek,
  encryptBuffer,
  encryptWithKey,
  decryptWithKey,
  decryptBuffer,
  decryptLegacyEntry,
} = require("./crypto-utils");
const {
  readVaultManifest,
  writeVaultManifest,
  vaultManifestExists,
  readEntries,
  writeEntryFile,
  entryPath,
  createSessionStorage,
} = require("./storage");
const { generateTotpSecret, isValidTotpCode, verifyTotpCode, base32Decode } = require("./totp");
const { parseEnvContent, serializeEnv } = require("./env-parser");
const { backupBeforePush, backupBeforePull } = require("./backup");
const { getGitRemote } = require("./git-remote");

function noopLog() {}

function missingPromptLine() {
  return Promise.reject(new Error("Interactive promptLine callback is required for this operation."));
}

/** Prevent path traversal: resolve under baseDir so load/save cannot read/write outside base. */
function resolvePathUnderBase(baseDir, requestedPath) {
  const baseReal = fs.realpathSync(path.resolve(baseDir));
  const resolved = path.resolve(baseDir, requestedPath);
  const parentDir = path.dirname(resolved);
  let parentReal;
  try {
    parentReal = fs.realpathSync(parentDir);
  } catch {
    throw new Error("Path escapes allowed directory.");
  }
  if (parentReal !== baseReal && !parentReal.startsWith(baseReal + path.sep)) {
    throw new Error("Path escapes allowed directory.");
  }
  return path.join(parentReal, path.basename(resolved));
}

/**
 * @param {import("./runtime").VaultRuntime} runtime
 */
function createVaultContext(runtime) {
  const config = createConfigApi(runtime);
  const sessionApi = createSessionStorage(config);

  function resolveVaultDir(vaultArg) {
    return config.resolveVaultDir(vaultArg);
  }

async function saveCommand(options) {
  const log = options.log || noopLog;
  const fileArg = options.file || options._[0];
  if (!fileArg) {
    throw new Error("save requires a filename. Example: vault save .env");
  }

  const sourcePath = path.resolve(runtime.cwd, fileArg);
  const vaultDir = resolveVaultDir(options.vault);
  const entryName = await resolveEntryNameForSave(sourcePath, options);
  const encryptedPath = entryPath(vaultDir, entryName);

  await assertFileExists(sourcePath);
  await fsp.mkdir(vaultDir, { recursive: true });
  await ensureVaultInitialized(vaultDir, options);

  if (!options.force && fs.existsSync(encryptedPath)) {
    throw new Error(`${encryptedPath} already exists. Re-run with --force to overwrite.`);
  }

  const session = await ensureUnlocked(vaultDir, options);
  const raw = await fsp.readFile(sourcePath);
  const payload = encryptWithKey(raw, session.dek, {
    entryName,
    sourceFile: path.basename(sourcePath),
    sourceDir: path.basename(path.dirname(sourcePath)),
  });

  await writeEntryFile(encryptedPath, payload);

  if (options.remove) {
    await fsp.unlink(sourcePath);
  }

  log(`Saved encrypted env: ${encryptedPath}\n`);
  if (options.remove) {
    log(`Removed plaintext source: ${sourcePath}\n`);
  }
}

async function loadCommand(options) {
  const log = options.log || noopLog;
  const vaultDir = resolveVaultDir(options.vault);
  const manifest = await readVaultManifest(vaultDir);
  const entries = await readEntries(vaultDir);
  if (entries.length === 0) {
    throw new Error(`No entries found in ${vaultDir}`);
  }

  const selectedName = options.name || options._[0];
  const selected = selectedName ? findByName(entries, selectedName) : await promptEntrySelection(entries, options);
  if (!selected) {
    throw new Error("No matching entry found.");
  }

  let plaintext;
  if (selected.payload.version === 1) {
    log("Loading legacy entry format (v1).\n");
    const legacyPassphrase = await cred.resolveSecret(runtime, options, PASS_ENV_ARG, "Enter legacy entry passphrase: ");
    plaintext = decryptLegacyEntry(selected.payload, legacyPassphrase);
  } else {
    if (!manifest) {
      throw new Error(`Vault is not initialized for v2 entries: ${vaultDir}`);
    }
    const session = await ensureUnlocked(vaultDir, options, manifest);
    plaintext = decryptWithKey(selected.payload, session.dek);
  }

  const defaultTargetName = selected.payload.sourceFile || ".env";
  // Restrict load target to cwd to prevent arbitrary file overwrite.
  const targetPath = resolvePathUnderBase(runtime.cwd, options.target || options._[1] || defaultTargetName);

  if (!options.force && fs.existsSync(targetPath)) {
    throw new Error(`${targetPath} already exists. Re-run with --force to overwrite.`);
  }

  await fsp.writeFile(targetPath, plaintext, { mode: 0o600 });
  log(`Decrypted ${selected.name} into ${targetPath}\n`);
}

async function listCommand(options) {
  const log = options.log || noopLog;
  const vaultDir = resolveVaultDir(options.vault);
  const manifest = await readVaultManifest(vaultDir);
  const entries = await readEntries(vaultDir);
  if (entries.length === 0 && !manifest) {
    log(`Vault is not initialized: ${vaultDir}\n`);
    return;
  }
  if (entries.length === 0) {
    log(`No entries found in ${vaultDir}\n`);
    return;
  }

  log(`Entries in ${vaultDir}:\n`);
  entries.forEach((entry, idx) => {
    log(`${String(idx + 1).padStart(2, " ")}. ${formatEntryLine(entry)}\n`);
  });
}

async function deleteCommand(options) {
  const log = options.log || noopLog;
  const vaultDir = resolveVaultDir(options.vault);
  const entries = await readEntries(vaultDir);
  if (entries.length === 0) {
    throw new Error(`No entries found in ${vaultDir}`);
  }

  const selectedName = options.name || options._[0];
  const selected = selectedName
    ? findByName(entries, selectedName)
    : await promptEntrySelectionInternal(entries, "delete", options);
  if (!selected) {
    throw new Error("No matching entry found.");
  }

  const confirm = await (options.promptLine || missingPromptLine)(`Delete '${selected.name}'? Type 'yes' to confirm: `);
  if (confirm.toLowerCase() !== "yes") {
    log("Delete canceled.\n");
    return;
  }

  await fsp.unlink(selected.path);
  log(`Deleted ${selected.name}\n`);
}

async function unlockCommand(options) {
  const log = options.log || noopLog;
  const vaultDir = resolveVaultDir(options.vault);
  const manifest = await readVaultManifest(vaultDir);
  if (!manifest) {
    throw new Error(`Vault is not initialized: ${vaultDir}`);
  }

  const session = await createUnlockedSession(vaultDir, options, manifest);
  log(`Vault unlocked until ${session.expiresAt}.\n`);
}

async function lockCommand(options) {
  const log = options.log || noopLog;
  const vaultDir = resolveVaultDir(options.vault);
  const sessionPath = await sessionApi.getSessionPath(vaultDir);
  if (!fs.existsSync(sessionPath)) {
    log("Vault already locked.\n");
    return;
  }

  await sessionApi.deleteSession(vaultDir);
  log("Vault locked.\n");
}

async function statusCommand(options) {
  const log = options.log || noopLog;
  const vaultDir = resolveVaultDir(options.vault);
  const manifest = await readVaultManifest(vaultDir);
  if (!manifest) {
    log(`Vault is not initialized: ${vaultDir}\n`);
    return;
  }

  const session = await sessionApi.readSession(vaultDir);
  if (session) {
    log(`Vault unlocked until ${session.expiresAt}.\n`);
    return;
  }

  log("Vault is locked.\n");
}

async function ensureVaultInitialized(vaultDir, options) {
  const log = options.log || noopLog;
  if (vaultManifestExists(vaultDir)) {
    return;
  }

  if (!options.silent) {
    log(`Initializing vault at ${vaultDir}\n`);
  }

  const passphrase = await cred.resolveSecret(runtime, options, PASS_ENV_ARG, "Create vault passphrase: ");
  const confirm = options[PASS_ENV_ARG] || options.passphrase
    ? passphrase
    : await cred.resolveSecret(runtime, options, PASS_ENV_ARG, "Confirm vault passphrase: ");

  if (passphrase !== confirm) {
    throw new Error("Passphrases do not match.");
  }
  if (!passphrase) {
    throw new Error("Passphrase cannot be empty.");
  }

  const useTotp = !options["no-totp"] && !options.noTotp;
  let encryptedTotpSecret = null;
  let totpBlock = null;
  let totpSecret = null;

  if (useTotp) {
    totpSecret = options["totp-secret"]
      ? options["totp-secret"].toUpperCase().replace(/\s+/g, "")
      : generateTotpSecret();

    base32Decode(totpSecret);
    if (!options.silent) {
      log("Set this TOTP secret in your authenticator app:\n");
      log(`${totpSecret}\n`);
      log("Then enter the current 6-digit code to verify setup.\n");
    }

    const code = await cred.resolveCode(runtime, options, "Enter TOTP code: ");
    if (!isValidTotpCode(code)) {
      throw new Error("Invalid TOTP code format.");
    }
    if (!verifyTotpCode(totpSecret, code)) {
      throw new Error("TOTP code verification failed.");
    }
  }

  const dek = crypto.randomBytes(DEK_BYTES);
  const salt = crypto.randomBytes(SALT_BYTES);
  const kek = deriveKek(passphrase, salt, PBKDF2_ITERATIONS);
  const wrappedDek = encryptBuffer(dek, kek);
  if (useTotp && totpSecret) {
    encryptedTotpSecret = encryptBuffer(Buffer.from(totpSecret, "utf8"), kek);
    totpBlock = {
      digits: TOTP_DIGITS,
      period: TOTP_PERIOD_SECONDS,
    };
  }

  const manifest = {
    version: PAYLOAD_VERSION,
    algorithm: "aes-256-gcm",
    kdf: {
      name: "pbkdf2-sha256",
      iterations: PBKDF2_ITERATIONS,
      salt: salt.toString("base64"),
    },
    wrappedDek,
    ...(encryptedTotpSecret !== null && { encryptedTotpSecret }),
    ...(totpBlock !== null && { totp: totpBlock }),
    createdAt: new Date().toISOString(),
  };

  await writeVaultManifest(vaultDir, manifest);
  if (!options.silent) {
    log(`Vault initialized: ${path.join(vaultDir, "vault.json")}\n`);
  }

  const ttlSeconds = parseTtlSeconds(options);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  const session = {
    version: 1,
    vaultPath: path.resolve(vaultDir),
    dek: dek.toString("base64"),
    expiresAt,
    createdAt: new Date().toISOString(),
  };
  await sessionApi.writeSession(vaultDir, session);
}

async function ensureUnlocked(vaultDir, options, manifestArg) {
  const existing = await sessionApi.readSession(vaultDir);
  if (existing) {
    return existing;
  }

  const manifest = manifestArg || (await readVaultManifest(vaultDir));
  if (!manifest) {
    throw new Error(`Vault is not initialized: ${vaultDir}`);
  }

  return createUnlockedSession(vaultDir, options, manifest);
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== "object") {
    throw new Error("Invalid vault manifest.");
  }
  if (manifest.version !== PAYLOAD_VERSION) {
    throw new Error(`Unsupported vault version: ${manifest.version}`);
  }
  if (manifest.algorithm !== "aes-256-gcm") {
    throw new Error(`Unsupported vault algorithm: ${manifest.algorithm}`);
  }
  if (!manifest.kdf || manifest.kdf.name !== "pbkdf2-sha256") {
    throw new Error("Unsupported vault KDF.");
  }
}

async function createUnlockedSession(vaultDir, options, manifest) {
  validateManifest(manifest);

  const passphrase = await cred.resolveSecret(runtime, options, PASS_ENV_ARG, "Enter vault passphrase: ");
  if (!passphrase) {
    throw new Error("Passphrase cannot be empty.");
  }

  const salt = Buffer.from(manifest.kdf.salt, "base64");
  const kek = deriveKek(passphrase, salt, manifest.kdf.iterations);

  let dek;
  try {
    dek = decryptBuffer(manifest.wrappedDek, kek);
  } catch {
    throw new Error("Failed to unlock vault. Check passphrase.");
  }

  const hasTotp = manifest.encryptedTotpSecret != null;
  if (hasTotp) {
    let totpSecret;
    try {
      totpSecret = decryptBuffer(manifest.encryptedTotpSecret, kek).toString("utf8");
    } catch {
      throw new Error("Failed to unlock vault. Check passphrase.");
    }
    const code = await cred.resolveCode(runtime, options, "Enter TOTP code: ");
    if (!isValidTotpCode(code)) {
      throw new Error("Invalid TOTP code format.");
    }
    if (!verifyTotpCode(totpSecret, code)) {
      throw new Error("Invalid TOTP code.");
    }
  }

  const ttlSeconds = parseTtlSeconds(options);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  const session = {
    version: 1,
    vaultPath: path.resolve(vaultDir),
    dek: dek.toString("base64"),
    expiresAt,
    createdAt: new Date().toISOString(),
  };

  await sessionApi.writeSession(vaultDir, session);
  return { dek, expiresAt };
}

function parseTtlSeconds(options) {
  if (options.ttl) {
    const ttl = Number.parseInt(options.ttl, 10);
    if (Number.isNaN(ttl) || ttl < 1) {
      throw new Error("--ttl must be a positive integer (seconds)");
    }
    return ttl;
  }

  const cfg = config.readConfigSync();
  if (Number.isInteger(cfg.unlockTtlSeconds) && cfg.unlockTtlSeconds > 0) {
    return cfg.unlockTtlSeconds;
  }

  return DEFAULT_UNLOCK_TTL_SECONDS;
}

async function setVaultCommand(options) {
  const log = options.log || noopLog;
  const vault = options.vault;
  if (!vault) {
    throw new Error("set-vault requires --vault <dir>.");
  }

  const resolvedVault = path.resolve(runtime.cwd, vault);
  const configPath = config.resolveConfigPath();
  const configDir = path.dirname(configPath);
  const prior = await config.readConfig();
  const next = {
    ...prior,
    defaultVault: resolvedVault,
  };

  if (options.ttl) {
    const ttl = Number.parseInt(options.ttl, 10);
    if (Number.isNaN(ttl) || ttl < 1) {
      throw new Error("--ttl must be a positive integer (seconds)");
    }
    next.unlockTtlSeconds = ttl;
  }

  await fsp.mkdir(configDir, { recursive: true });
  await fsp.writeFile(configPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  log(`Default vault set to: ${resolvedVault}\n`);
  log(`Config file: ${configPath}\n`);
}

async function showConfigCommand(options = {}) {
  const log = options.log || noopLog;
  const configPath = config.resolveConfigPath();
  const cfg = await config.readConfig();
  const defaultVault = cfg.defaultVault || "(not set)";
  const ttl = cfg.unlockTtlSeconds || DEFAULT_UNLOCK_TTL_SECONDS;
  log(`Config file: ${configPath}\n`);
  log(`defaultVault: ${defaultVault}\n`);
  log(`unlockTtlSeconds: ${ttl}\n`);
}

/**
 * Push vault entry env key/values to GitHub Actions secrets or GitLab CI variables.
 * Backs up the entry by default before push.
 * If --repo is omitted and cwd is inside a git repo with origin, uses that remote after user confirmation.
 */
async function pushSecretsCommand(options) {
  const log = options.log || noopLog;
  let provider = (options.provider || "").toLowerCase();
  let repo = options.repo;

  if (!repo || typeof repo !== "string") {
    const remote = await getGitRemote(runtime.cwd);
    if (remote) {
      const confirm = await (options.promptLine || missingPromptLine)(
        `Push to origin? ${remote.repo} (${remote.provider}). Confirm? [y/N]: `
      );
      if (confirm.toLowerCase() !== "y" && confirm.toLowerCase() !== "yes") {
        throw new Error("push-secrets requires --repo (e.g. owner/repo or project-id) or confirm origin.");
      }
      provider = remote.provider;
      repo = remote.repo;
    } else {
      throw new Error("push-secrets requires --repo (e.g. owner/repo or project-id). Not in a git repo with origin.");
    }
  }
  if (provider !== "github" && provider !== "gitlab") {
    throw new Error("push-secrets requires --provider github|gitlab");
  }

  // Check token first so the user knows upfront if they can continue.
  if (provider === "github") {
    const github = require("./remote-github");
    github.resolveToken(options, runtime.env);
  } else {
    const gitlab = require("./remote-gitlab");
    gitlab.resolveToken(options, runtime.env);
  }

  const vaultDir = resolveVaultDir(options.vault);
  const manifest = await readVaultManifest(vaultDir);
  if (!manifest) {
    throw new Error(`Vault is not initialized: ${vaultDir}`);
  }
  const entries = await readEntries(vaultDir);
  const entryName = options.name || options.entry || options._[0];
  const selected = entryName ? findByName(entries, entryName) : await promptEntrySelectionInternal(entries, "push", options);
  if (!selected) {
    throw new Error("No matching entry found.");
  }

  const session = await ensureUnlocked(vaultDir, options, manifest);
  const plaintext = decryptWithKey(selected.payload, session.dek);
  const content = Buffer.isBuffer(plaintext) ? plaintext.toString("utf8") : String(plaintext);
  const { keys, env } = parseEnvContent(content);
  if (keys.length === 0) {
    throw new Error("Entry has no KEY=value lines to push.");
  }

  const doBackup = !options["no-backup"];
  if (doBackup) {
    const { backupPath } = await backupBeforePush(vaultDir, selected.path, selected.name);
    if (!options.silent) {
      log(`Backup: ${backupPath}\n`);
    }
  }

  if (provider === "github") {
    const github = require("./remote-github");
    const token = github.resolveToken(options, runtime.env);
    const { owner, repo: repoName } = github.parseRepo(repo);
    for (const key of keys) {
      const value = env[key] ?? "";
      await github.setRepositorySecret(owner, repoName, key, value, token);
      if (!options.silent) log(`Pushed secret: ${key}\n`);
    }
    log(`Pushed ${keys.length} secrets to GitHub ${repo}.\n`);
  } else {
    const gitlab = require("./remote-gitlab");
    const token = gitlab.resolveToken(options, runtime.env);
    const baseUrl = gitlab.resolveBaseUrl(options, runtime.env);
    const projectId = gitlab.resolveProjectId(repo);
    for (const key of keys) {
      const value = env[key] ?? "";
      await gitlab.setProjectVariable(projectId, key, value, token, baseUrl);
      if (!options.silent) log(`Pushed variable: ${key}\n`);
    }
    log(`Pushed ${keys.length} variables to GitLab ${repo}.\n`);
  }
}

/**
 * Pull env key/values from GitLab CI variables into a vault entry.
 * GitHub does not expose secret values via API; pull is only supported for GitLab.
 * Backs up existing vault entry and optional remote snapshot by default.
 */
async function pullSecretsCommand(options) {
  const log = options.log || noopLog;
  const provider = (options.provider || "").toLowerCase();
  if (provider !== "gitlab") {
    throw new Error("pull-secrets is only supported for GitLab (GitHub does not expose secret values). Use --provider gitlab.");
  }

  const repo = options.repo;
  if (!repo || typeof repo !== "string") {
    throw new Error("pull-secrets requires --repo (project-id or group/project)");
  }

  const vaultDir = resolveVaultDir(options.vault);
  await fsp.mkdir(vaultDir, { recursive: true });
  await ensureVaultInitialized(vaultDir, options);

  const gitlab = require("./remote-gitlab");
  const token = gitlab.resolveToken(options, runtime.env);
  const baseUrl = gitlab.resolveBaseUrl(options, runtime.env);
  const projectId = gitlab.resolveProjectId(repo);

  const variables = await gitlab.listProjectVariables(projectId, token, baseUrl);
  const keys = variables.map((v) => v.key);
  if (keys.length === 0) {
    log("No variables found in GitLab project.\n");
    return;
  }

  const env = Object.create(null);
  for (const { key, value } of variables) {
    if (Object.hasOwn(env, key)) throw new Error(`Multiple GitLab scopes for ${key}. Pull cancelled.`);
    if (typeof value !== "string") throw new Error(`Missing GitLab value for ${key}. Pull cancelled.`);
    env[key] = value;
  }

  const entryName = sanitizeEntryName(options.name || options.entry || options._[0] || "gitlab-env");
  const encryptedPath = entryPath(vaultDir, entryName);
  const doBackup = !options["no-backup"];

  if (doBackup && fs.existsSync(encryptedPath)) {
    const { backupPaths } = await backupBeforePull(vaultDir, encryptedPath, entryName);
    if (!options.silent && backupPaths.length > 0) log(`Backup: ${backupPaths[0]}\n`);
  } else if (doBackup) {
    const { backupPaths } = await backupBeforePull(vaultDir, null, null, {
      keys,
      provider: "gitlab",
      repo,
    });
    if (!options.silent && backupPaths.length > 0) {
      log(`Backup snapshot: ${backupPaths[0]}\n`);
    }
  }

  const session = await ensureUnlocked(vaultDir, options);
  const envContent = serializeEnv(env, keys);
  const payload = encryptWithKey(Buffer.from(envContent, "utf8"), session.dek, {
    entryName,
    sourceFile: ".env",
    sourceDir: "gitlab",
  });
  await writeEntryFile(encryptedPath, payload);
  log(`Pulled ${keys.length} variables into vault entry: ${entryName}\n`);
}

async function promptEntrySelection(entries, options) {
  return promptEntrySelectionInternal(entries, "load", options);
}

async function promptEntrySelectionInternal(entries, actionLabel, options) {
    const log = (options && options.log) || noopLog;
  let candidates = entries;

  while (true) {
    log(`Choose an env entry to ${actionLabel} (number or search by file/folder):\n`);
    candidates.forEach((entry, index) => {
      log(`${index + 1}. ${formatEntryLine(entry)}\n`);
    });

    const answer = (await (options.promptLine || missingPromptLine)("Selection/Search: ")).trim();
    if (!answer) {
      throw new Error("Selection cannot be empty.");
    }

    const selectedIndex = Number.parseInt(answer, 10) - 1;
    if (!Number.isNaN(selectedIndex) && selectedIndex >= 0 && selectedIndex < candidates.length) {
      return candidates[selectedIndex];
    }

    const filtered = filterEntries(entries, answer);
    if (filtered.length === 0) {
      log(`No matches for '${answer}'. Try again.\n`);
      continue;
    }
    if (filtered.length === 1) {
      return filtered[0];
    }

    log(`Found ${filtered.length} matches. Narrow your search or pick a number.\n`);
    candidates = filtered;
  }
}

async function resolveEntryNameForSave(sourcePath, options) {
  if (options.name || options._[1]) {
    return sanitizeEntryName(options.name || options._[1]);
  }

  return sanitizeEntryName(path.basename(sourcePath));
}

async function assertFileExists(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) {
      throw new Error(`${filePath} is not a file.`);
    }
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`File not found: ${filePath}`);
    }
    throw error;
  }
}

// --- Headless API for TUI (options.silent = true avoids stdout) ---

async function getVaultStatus(vaultDir) {
  const manifest = await readVaultManifest(vaultDir);
  const session = await sessionApi.readSession(vaultDir);
  return {
    initialized: !!manifest,
    unlocked: !!session,
    expiresAt: session ? session.expiresAt : undefined,
    hasTotp: !!(manifest && manifest.encryptedTotpSecret != null),
  };
}

async function getEntriesList(vaultDir) {
  await fsp.mkdir(vaultDir, { recursive: true });
  return readEntries(vaultDir);
}

async function loadEntryToPath(vaultDir, entryName, targetPath, options = {}) {
  // Validate target path so TUI/API cannot write outside cwd (e.g. from payload.sourceFile).
  const safeTargetPath = resolvePathUnderBase(runtime.cwd, targetPath);
  const manifest = await readVaultManifest(vaultDir);
  const entries = await readEntries(vaultDir);
  const selected = findByName(entries, entryName);
  if (!selected) {
    throw new Error(`No matching entry: ${entryName}`);
  }
  let plaintext;
  if (selected.payload.version === 1) {
    const legacyPassphrase = options.passphrase ?? (await cred.resolveSecret(runtime, options, PASS_ENV_ARG, ""));
    plaintext = decryptLegacyEntry(selected.payload, legacyPassphrase);
  } else {
    if (!manifest) {
      throw new Error(`Vault not initialized: ${vaultDir}`);
    }
    const session = await ensureUnlocked(vaultDir, options, manifest);
    plaintext = decryptWithKey(selected.payload, session.dek);
  }
  if (!options.force && fs.existsSync(safeTargetPath)) {
    throw new Error(`${safeTargetPath} already exists`);
  }
  await fsp.writeFile(safeTargetPath, plaintext, { mode: 0o600, flag: options.force ? "w" : "wx" });
}

/**
 * Returns decrypted plaintext of an entry (for display only). Does not write to disk.
 * @param {string} vaultDir
 * @param {string} entryName
 * @param {object} options
 * @returns {Promise<string>}
 */
async function getEntryPlaintext(vaultDir, entryName, options = {}) {
  const manifest = await readVaultManifest(vaultDir);
  const entries = await readEntries(vaultDir);
  const selected = findByName(entries, entryName);
  if (!selected) {
    throw new Error(`No matching entry: ${entryName}`);
  }
  let plaintext;
  if (selected.payload.version === 1) {
    const legacyPassphrase = options.passphrase ?? (await cred.resolveSecret(runtime, options, PASS_ENV_ARG, ""));
    plaintext = decryptLegacyEntry(selected.payload, legacyPassphrase);
  } else {
    if (!manifest) {
      throw new Error(`Vault not initialized: ${vaultDir}`);
    }
    const session = await ensureUnlocked(vaultDir, options, manifest);
    plaintext = decryptWithKey(selected.payload, session.dek);
  }
  return Buffer.isBuffer(plaintext) ? plaintext.toString("utf8") : String(plaintext);
}

async function deleteEntryByName(vaultDir, entryName) {
  const entries = await readEntries(vaultDir);
  const selected = findByName(entries, entryName);
  if (!selected) {
    throw new Error(`No matching entry: ${entryName}`);
  }
  await fsp.unlink(selected.path);
}

async function saveFileToVault(vaultDir, sourcePath, entryName, options = {}) {
  const opts = { ...options, silent: options.silent ?? true };
  await assertFileExists(sourcePath);
  await fsp.mkdir(vaultDir, { recursive: true });
  await ensureVaultInitialized(vaultDir, opts);
  const encryptedPath = entryPath(vaultDir, entryName);
  if (!opts.force && fs.existsSync(encryptedPath)) {
    throw new Error(`${encryptedPath} already exists. Use force to overwrite.`);
  }
  const session = await ensureUnlocked(vaultDir, opts);
  const raw = await fsp.readFile(sourcePath);
  const payload = encryptWithKey(raw, session.dek, {
    entryName,
    sourceFile: path.basename(sourcePath),
    sourceDir: path.basename(path.dirname(sourcePath)),
  });
  await writeEntryFile(encryptedPath, payload);
  if (opts.remove) {
    await fsp.unlink(sourcePath);
  }
}

async function unlockWithCredentials(vaultDir, options) {
  const manifest = await readVaultManifest(vaultDir);
  if (!manifest) {
    throw new Error(`Vault is not initialized: ${vaultDir}`);
  }
  return createUnlockedSession(vaultDir, options, manifest);
}

async function lockVault(vaultDir) {
  await sessionApi.deleteSession(vaultDir);
}

async function getConfigForTui() {
  const cfg = await config.readConfig();
  return {
    defaultVault: cfg.defaultVault,
    unlockTtlSeconds: cfg.unlockTtlSeconds ?? DEFAULT_UNLOCK_TTL_SECONDS,
  };
}

async function setConfigFromTui(updates) {
  const configPath = config.resolveConfigPath();
  const configDir = path.dirname(configPath);
  const prior = await config.readConfig();
  const next = { ...prior, ...updates };
  await fsp.mkdir(configDir, { recursive: true });
  await fsp.writeFile(configPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
}


  return {
    runtime,
    config,
    resolveVaultDir,
    resolvePathUnderBase,
    saveCommand,
    loadCommand,
    listCommand,
    deleteCommand,
    unlockCommand,
    lockCommand,
    statusCommand,
    setVaultCommand,
    showConfigCommand,
    pushSecretsCommand,
    pullSecretsCommand,
    getVaultStatus,
    getEntriesList,
    loadEntryToPath,
    getEntryPlaintext,
    deleteEntryByName,
    saveFileToVault,
    unlockWithCredentials,
    lockVault,
    getConfigForTui,
    setConfigFromTui,
  };
}


module.exports = {
  createVaultContext,
  resolvePathUnderBase,
};
