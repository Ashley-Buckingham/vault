"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const vscode = require("vscode");
const vaultCore = require("@vault/core");
const { compareSecrets } = require("./sync-diff");

/** @typedef {'status' | 'section' | 'envFile' | 'vaultEntry' | 'message'} VaultItemKind */

/**
 * Build a vault runtime for the current VS Code workspace (logical cwd = first workspace folder).
 * @param {vscode.ExtensionContext} context
 * @returns {import("@vault/core/src/runtime").VaultRuntime}
 */
function runtimeForWorkspace(context) {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  const cwd = folder ? folder.uri.fsPath : process.cwd();
  return {
    cwd,
    env: process.env,
    homedir: os.homedir(),
    stdinIsTTY: false,
  };
}

/**
 * Resolve configured vault directory (absolute).
 * @param {vscode.ExtensionContext} context
 * @returns {string}
 */
function resolveVaultDirPath(context) {
  const config = vscode.workspace.getConfiguration("vault");
  const raw = config.get("path", "");
  const rt = runtimeForWorkspace(context);
  return vaultCore.createVaultContext(rt).resolveVaultDir(raw.trim() || undefined);
}

/**
 * Discover workspace env-like files (plaintext candidates). Excludes `*.env.enc.json` ciphertext files.
 * @param {vscode.ExtensionContext} context
 * @param {string} fileExt
 * @returns {Promise<vscode.Uri[]>}
 */
async function findWorkspaceEnvUris(context, fileExt) {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!folder) {
    return [];
  }
  const uris = await vscode.workspace.findFiles(
    new vscode.RelativePattern(folder, "**/.env*"),
    "**/node_modules/**",
    100
  );
  return uris.filter((u) => !u.fsPath.endsWith(fileExt));
}

/**
 * Pair vault entry payload to a workspace file path (basename + parent basename only; see @vault/core save metadata).
 * @param {{ sourceFile?: string, sourceDir?: string }} payload
 * @param {string} fsPath
 * @returns {boolean}
 */
function entryPayloadMatchesPath(payload, fsPath) {
  if (!payload || !payload.sourceFile || !payload.sourceDir) {
    return false;
  }
  return (
    path.basename(fsPath) === payload.sourceFile &&
    path.basename(path.dirname(fsPath)) === payload.sourceDir
  );
}

/**
 * Find the vault entry whose saved metadata matches this file path.
 * @param {Array<{ name: string, payload: object }>} entries
 * @param {string} fsPath
 * @returns {{ name: string, payload: object } | undefined}
 */
function findEntryForPath(entries, fsPath) {
  return entries.find((e) => e.payload && entryPayloadMatchesPath(e.payload, fsPath));
}

/**
 * Whether some workspace env URI corresponds to this vault entry metadata.
 * @param {vscode.Uri[]} envUris
 * @param {{ payload: object }} entry
 * @returns {boolean}
 */
function entryHasPlaintextInWorkspace(envUris, entry) {
  if (!entry.payload) {
    return false;
  }
  return envUris.some((uri) => entryPayloadMatchesPath(entry.payload, uri.fsPath));
}

/**
 * @param {object} payload
 * @returns {string}
 */
function formatPayloadHint(payload) {
  if (payload && payload.sourceDir && payload.sourceFile) {
    return `${payload.sourceDir}/${payload.sourceFile}`;
  }
  return "";
}

/**
 * @param {vscode.ExtensionContext} context
 * @returns {Promise<{
 *   vaultDir: string,
 *   fetchError: Error | null,
 *   status: { initialized: boolean, unlocked: boolean, hasTotp?: boolean } | null,
 *   entries: Array<{ name: string, path: string, payload: object }>,
 *   envUris: vscode.Uri[],
 * }>}
 */
async function discoverVaultTreeData(context) {
  const FILE_EXT = vaultCore.constants.FILE_EXT;
  const vaultDir = resolveVaultDirPath(context);
  const rt = runtimeForWorkspace(context);
  const ctx = vaultCore.createVaultContext(rt);
  /** @type {Error | null} */
  let fetchError = null;
  /** @type {{ initialized: boolean, unlocked: boolean } | null} */
  let status = null;
  /** @type {Array<{ name: string, path: string, payload: object }>} */
  let entries = [];

  try {
    status = await ctx.getVaultStatus(vaultDir);
    if (status.initialized) {
      entries = await ctx.getEntriesList(vaultDir);
    }
  } catch (err) {
    fetchError = err instanceof Error ? err : new Error(String(err));
  }

  const envUris = await findWorkspaceEnvUris(context, FILE_EXT);

  return {
    vaultDir,
    fetchError,
    status,
    entries,
    envUris,
  };
}

/**
 * Sync menu `when` clauses (unlock/lock vs create vault) with vault manifest state.
 * @param {Awaited<ReturnType<typeof discoverVaultTreeData>>} data
 * @returns {void}
 */
function syncVaultUiContext(data) {
  const st = data.status;
  const initialized = !!(st && st.initialized);
  void vscode.commands.executeCommand("setContext", "vault:initialized", initialized);
  void vscode.commands.executeCommand("setContext", "vault:notInitialized", !!st && !initialized);
  void vscode.commands.executeCommand("setContext", "vault:unlocked", initialized && !!st.unlocked);
  void vscode.commands.executeCommand("setContext", "vault:locked", initialized && !st.unlocked);
}

async function promptSecret(prompt) {
  const value = await vscode.window.showInputBox({ prompt, password: true, ignoreFocusOut: true });
  if (value === undefined) throw new Error("Cancelled");
  return value;
}

async function vaultOptions(status) {
  const options = { silent: true, promptSecret, promptTotp: promptSecret };
  if (!status.initialized) {
    const choice = await vscode.window.showQuickPick(["Passphrase and TOTP", "Passphrase only"], {
      placeHolder: "Choose how to unlock this vault",
    });
    if (!choice) throw new Error("Cancelled");
    options.noTotp = choice === "Passphrase only";
    if (!options.noTotp) {
      const seed = vaultCore.totp.generateTotpSecret();
      options["totp-secret"] = seed;
      options.promptTotp = () => promptSecret(`Add this key to your authenticator and enter its six-digit code — ${seed}`);
    }
  }
  return options;
}

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  const output = vscode.window.createOutputChannel("Vault");

  const tree = new VaultTreeProvider(context, output);
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("vaultEntries", tree),
    vscode.window.registerTreeDataProvider("vaultGitSync", { getTreeItem: (item) => item, getChildren: () => [] }),
    vscode.commands.registerCommand("vault.refresh", () => tree.refresh()),
    vscode.commands.registerCommand("vault.unlock", () => unlockVault(context, output)),
    vscode.commands.registerCommand("vault.lock", () => lockVault(context, output)),
    vscode.commands.registerCommand("vault.status", () => showStatus(context, output)),
    vscode.commands.registerCommand("vault.pushSecrets", (item) => syncRemote(context, output, "push", item)),
    vscode.commands.registerCommand("vault.pullSecrets", () => syncRemote(context, output, "pull")),
    vscode.commands.registerCommand("vault.checkSecrets", (item) => syncRemote(context, output, "check", item)),
    vscode.commands.registerCommand("vault.manageTokens", () => manageGitTokens(context)),
    vscode.commands.registerCommand("vault.openSettings", () => vscode.commands.executeCommand("workbench.action.openSettings", "@ext:vault.vault-vscode")),
    vscode.commands.registerCommand("vault.loadEntry", (item) => loadEntry(context, output, item)),
    vscode.commands.registerCommand("vault.saveActiveFile", () => saveActiveFile(context, output)),
    vscode.commands.registerCommand("vault.encryptFile", (item) => encryptFile(context, output, item)),
    vscode.commands.registerCommand("vault.createVault", () => encryptFile(context, output, undefined)),
    vscode.commands.registerCommand("vault.openEnvFile", (item) => openEnvFile(item)),
    vscode.commands.registerCommand("vault.deleteEntry", (item) => deleteEntry(context, output, item))
  );

  void vscode.commands.executeCommand("setContext", "vault:initialized", false);
  void vscode.commands.executeCommand("setContext", "vault:notInitialized", true);
  void vscode.commands.executeCommand("setContext", "vault.gitProvider", "unknown");
  const updateOrigin = async () => {
    const remote = await workspaceOrigin(context);
    await vscode.commands.executeCommand("setContext", "vault.gitProvider", remote?.provider || "unknown");
  };
  void updateOrigin();

  let watchers = [];
  const watchFiles = () => {
    watchers.forEach((watcher) => watcher.dispose());
    const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    watchers = [];
    if (!folder) return;
    watchers.push(
      vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/.env*")),
      vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(resolveVaultDirPath(context), "**/*")),
      vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/.git/config"))
    );
    for (const w of watchers) {
      w.onDidChange(() => tree.refresh());
      w.onDidCreate(() => tree.refresh());
      w.onDidDelete(() => tree.refresh());
      w.onDidChange(() => { void updateOrigin(); });
      w.onDidCreate(() => { void updateOrigin(); });
      w.onDidDelete(() => { void updateOrigin(); });
    }
  };
  watchFiles();
  context.subscriptions.push({ dispose: () => watchers.forEach((watcher) => watcher.dispose()) });
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("vault.path")) {
      watchFiles();
      tree.refresh();
    }
  }), vscode.workspace.onDidChangeWorkspaceFolders(() => {
    watchFiles();
    tree.refresh();
    void updateOrigin();
  }));
  if (vscode.window.onDidChangeWindowState) context.subscriptions.push(vscode.window.onDidChangeWindowState((state) => { if (state.focused) void updateOrigin(); }));
  context.subscriptions.push(output);
}

/**
 * @implements {vscode.TreeDataProvider<VaultTreeItem>}
 */
class VaultTreeProvider {
  /**
   * @param {vscode.ExtensionContext} context
   * @param {vscode.OutputChannel} output
   */
  constructor(context, output) {
    this.context = context;
    this.output = output;
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChange.event;
    /** @type {Awaited<ReturnType<typeof discoverVaultTreeData>> | null} */
    this._data = null;
  }

  refresh() {
    this._data = null;
    this._onDidChange.fire();
  }

  /**
   * @returns {vscode.ProviderResult<VaultTreeItem>}
   */
  getTreeItem(element) {
    return element;
  }

  /**
   * @param {VaultTreeItem | undefined} element
   * @returns {Promise<VaultTreeItem[]>}
   */
  async getChildren(element) {
    if (!this._data) {
      try {
        this._data = await discoverVaultTreeData(this.context);
      } catch (err) {
        this.output.appendLine(String(err && err.message ? err.message : err));
        this._data = {
          vaultDir: resolveVaultDirPath(this.context),
          fetchError: err instanceof Error ? err : new Error(String(err)),
          status: null,
          entries: [],
          envUris: [],
        };
      }
    }

    const data = this._data;
    if (!element) {
      const roots = this.getRootChildren(data);
      syncVaultUiContext(data);
      return roots;
    }
    if (element.kind === "section" && element.sectionId === "workspace") {
      return this.getWorkspaceEnvChildren(data);
    }
    if (element.kind === "section" && element.sectionId === "vault") {
      return this.getVaultEntryChildren(data);
    }
    return [];
  }

  /**
   * @param {Awaited<ReturnType<typeof discoverVaultTreeData>>} data
   * @returns {VaultTreeItem[]}
   */
  getRootChildren(data) {
    const items = [];

    if (data.fetchError) {
      items.push(
        VaultTreeItem.message(
          `Error: ${data.fetchError.message}`,
          "Vault could not read vault status or entries. Check vault.path and permissions."
        )
      );
    }

    const st = data.status;
    if (st && !st.initialized) {
      items.push(VaultTreeItem.statusUninitialized(data.vaultDir));
      items.push(VaultTreeItem.createVaultHint());
    } else {
      const statusText = st
        ? `status: ${st.unlocked ? "unlocked" : "locked"}`
        : "status: unknown";
      const tip = data.fetchError
        ? String(data.fetchError.message)
        : st
          ? `Vault at ${data.vaultDir}. ${st.unlocked ? "Session active." : "Locked — use Unlock or load/decrypt."}`
          : statusText;
      items.push(VaultTreeItem.statusRow(statusText, tip));
    }

    items.push(
      new VaultTreeItem({
        kind: "section",
        sectionId: "workspace",
        label: "Workspace env files",
        collapsibleState: vscode.TreeItemCollapsibleState.Expanded,
        contextValue: "section-workspace",
        tooltip: "Plaintext .env* files in the workspace (excluding *.env.enc.json).",
      })
    );

    items.push(
      new VaultTreeItem({
        kind: "section",
        sectionId: "vault",
        label: "Vault entries (encrypted)",
        collapsibleState: vscode.TreeItemCollapsibleState.Expanded,
        contextValue: "section-vault",
        tooltip: "Encrypted entries stored under the vault directory.",
      })
    );

    return items;
  }

  /**
   * @param {Awaited<ReturnType<typeof discoverVaultTreeData>>} data
   * @returns {VaultTreeItem[]}
   */
  getWorkspaceEnvChildren(data) {
    if (data.envUris.length === 0) {
      return [
        VaultTreeItem.message(
          "No .env* files found",
          "Open a folder and add files matching **/.env* (node_modules excluded)."
        ),
      ];
    }
    return data.envUris.map((uri) => {
      const rel = vscode.workspace.asRelativePath(uri);
      const paired = findEntryForPath(data.entries, uri.fsPath);
      const description = paired ? `vault: ${paired.name}` : "no vault entry";
      const label = rel;
      return VaultTreeItem.envFile({
        label,
        description,
        uri,
        tooltip: [
          uri.fsPath,
          paired
            ? `Linked vault entry: ${paired.name} (metadata: ${formatPayloadHint(paired.payload)})`
            : "No vault entry matches basename + parent folder name metadata.",
        ].join("\n"),
      });
    });
  }

  /**
   * @param {Awaited<ReturnType<typeof discoverVaultTreeData>>} data
   * @returns {VaultTreeItem[]}
   */
  getVaultEntryChildren(data) {
    const st = data.status;
    if (!st || !st.initialized) {
      return [
        VaultTreeItem.message(
          "No vault yet",
          'Use the toolbar "Create vault", click "Create vault (encrypt first file…)" above, or run vault save in a terminal.'
        ),
      ];
    }
    if (data.entries.length === 0) {
      return [VaultTreeItem.message("No entries", "Save a plaintext env file into the vault to create an entry.")];
    }
    return data.entries.map((e) => {
      const hint = formatPayloadHint(e.payload);
      const hasPlain = entryHasPlaintextInWorkspace(data.envUris, e);
      const description = hasPlain ? "plaintext in workspace" : hint || "encrypted";
      const tooltipLines = [
        `Entry: ${e.name}`,
        e.path,
        hint ? `Saved from: ${hint}` : "",
        hasPlain ? "A matching workspace .env* file exists (basename + parent folder)." : "",
      ]
        .filter(Boolean)
        .join("\n");
      return VaultTreeItem.vaultEntry({
        label: e.name,
        description,
        entryName: e.name,
        tooltip: tooltipLines,
      });
    });
  }
}

class VaultTreeItem extends vscode.TreeItem {
  /**
   * @param {object} opts
   * @param {VaultItemKind} opts.kind
   * @param {string} opts.label
   * @param {vscode.TreeItemCollapsibleState} [opts.collapsibleState]
   * @param {string} [opts.contextValue]
   * @param {'workspace' | 'vault'} [opts.sectionId]
   * @param {string} [opts.entryName]
   * @param {vscode.Uri} [opts.envUri]
   * @param {string} [opts.description]
   * @param {string} [opts.tooltip]
   */
  constructor(opts) {
    super(opts.label, opts.collapsibleState ?? vscode.TreeItemCollapsibleState.None);
    this.kind = opts.kind;
    this.sectionId = opts.sectionId;
    this.entryName = opts.entryName;
    this.envUri = opts.envUri;
    if (opts.contextValue) {
      this.contextValue = opts.contextValue;
    }
    if (opts.description) {
      this.description = opts.description;
    }
    if (opts.tooltip) {
      this.tooltip = opts.tooltip;
    }
    if (opts.command) {
      this.command = opts.command;
    } else if (opts.envUri) {
      this.resourceUri = opts.envUri;
      this.command = {
        command: "vault.openEnvFile",
        title: "Open file",
        arguments: [this],
      };
    }
    if (opts.iconId) {
      this.iconPath = new vscode.ThemeIcon(opts.iconId);
    }
    if (opts.kind === "envFile") {
      this.iconPath = new vscode.ThemeIcon("unlock");
    }
    if (opts.kind === "vaultEntry") {
      this.iconPath = new vscode.ThemeIcon("lock");
    }
  }

  /**
   * @param {string} text
   * @param {string} tooltip
   * @returns {VaultTreeItem}
   */
  static message(text, tooltip) {
    return new VaultTreeItem({
      kind: "message",
      label: text,
      contextValue: "message",
      tooltip,
    });
  }

  /**
   * @param {string} label
   * @param {string} tooltip
   * @returns {VaultTreeItem}
   */
  static statusRow(label, tooltip) {
    return new VaultTreeItem({
      kind: "status",
      label,
      contextValue: "status",
      tooltip,
    });
  }

  /**
   * @param {string} vaultDir
   * @returns {VaultTreeItem}
   */
  static statusUninitialized(vaultDir) {
    const manifestPath = path.join(vaultDir, "vault.json");
    return new VaultTreeItem({
      kind: "status",
      label: "status: not initialized",
      description: "create vault →",
      contextValue: "vaultUninit",
      iconId: "info",
      tooltip: [
        "No vault manifest yet — encrypting a file creates the vault and vault.json.",
        "",
        `Expected manifest: ${manifestPath}`,
        "",
        "Click this row or use the toolbar “Create vault”, or encrypt a file under “Workspace env files”.",
        "Choose a passphrase with or without an authenticator code.",
      ].join("\n"),
      command: {
        command: "vault.createVault",
        title: "Create vault",
        arguments: [],
      },
    });
  }

  /**
   * @returns {VaultTreeItem}
   */
  static createVaultHint() {
    return new VaultTreeItem({
      kind: "message",
      label: "Create vault (encrypt first file…)",
      contextValue: "vaultOnboarding",
      iconId: "add",
      tooltip:
        "Opens the file picker to encrypt a file into the vault — this creates vault.json and your passphrase-backed vault.",
      command: {
        command: "vault.createVault",
        title: "Create vault",
        arguments: [],
      },
    });
  }

  /**
   * @param {object} p
   * @param {string} p.label
   * @param {string} p.description
   * @param {vscode.Uri} p.uri
   * @param {string} p.tooltip
   * @returns {VaultTreeItem}
   */
  static envFile(p) {
    return new VaultTreeItem({
      kind: "envFile",
      label: p.label,
      description: p.description,
      envUri: p.uri,
      tooltip: p.tooltip,
      contextValue: "envPlain",
    });
  }

  /**
   * @param {object} p
   * @param {string} p.label
   * @param {string} p.description
   * @param {string} p.entryName
   * @param {string} p.tooltip
   * @returns {VaultTreeItem}
   */
  static vaultEntry(p) {
    return new VaultTreeItem({
      kind: "vaultEntry",
      label: p.label,
      description: p.description,
      entryName: p.entryName,
      tooltip: p.tooltip,
      contextValue: "vaultEntry",
    });
  }
}

/**
 * Open a workspace env file in the editor.
 * @param {VaultTreeItem | string | undefined} itemOrPath
 * @returns {Promise<void>}
 */
async function openEnvFile(itemOrPath) {
  const uri = resolveEnvUri(itemOrPath);
  if (!uri) {
    vscode.window.showWarningMessage("Select a workspace env file in the Vault tree.");
    return;
  }
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
}

/**
 * @param {VaultTreeItem | string | undefined} itemOrPath
 * @returns {vscode.Uri | undefined}
 */
function resolveEnvUri(itemOrPath) {
  if (!itemOrPath) {
    return undefined;
  }
  if (typeof itemOrPath === "string") {
    return vscode.Uri.file(itemOrPath);
  }
  return itemOrPath.envUri;
}

/**
 * @param {vscode.ExtensionContext} context
 */
function makeCtx(context) {
  const rt = runtimeForWorkspace(context);
  return vaultCore.createVaultContext(rt);
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {vscode.OutputChannel} output
 */
async function unlockVault(context, output) {
  const vaultDir = resolveVaultDirPath(context);
  const passphrase = await vscode.window.showInputBox({
    prompt: "Vault passphrase",
    password: true,
    ignoreFocusOut: true,
  });
  if (!passphrase) {
    return;
  }
  const ctx = makeCtx(context);
  const st = await ctx.getVaultStatus(vaultDir);
  let totpCode;
  if (st.hasTotp) {
    totpCode =
      (await vscode.window.showInputBox({
        prompt: "TOTP code",
        ignoreFocusOut: true,
      })) || "";
  }
  try {
    await ctx.unlockWithCredentials(vaultDir, {
      passphrase,
      totpCode: totpCode || undefined,
      silent: true,
    });
    output.appendLine("Vault unlocked.");
    vscode.window.showInformationMessage("Vault unlocked.");
    await vscode.commands.executeCommand("vault.refresh");
  } catch (err) {
    output.appendLine(String(err && err.message ? err.message : err));
    vscode.window.showErrorMessage(String(err && err.message ? err.message : err));
  }
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {vscode.OutputChannel} output
 */
async function lockVault(context, output) {
  const vaultDir = resolveVaultDirPath(context);
  try {
    await makeCtx(context).lockVault(vaultDir);
    output.appendLine("Vault locked.");
    vscode.window.showInformationMessage("Vault locked.");
    await vscode.commands.executeCommand("vault.refresh");
  } catch (err) {
    output.appendLine(String(err && err.message ? err.message : err));
    vscode.window.showErrorMessage(String(err && err.message ? err.message : err));
  }
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {vscode.OutputChannel} output
 */
async function showStatus(context, output) {
  const vaultDir = resolveVaultDirPath(context);
  try {
    const s = await makeCtx(context).getVaultStatus(vaultDir);
    const msg = `initialized=${s.initialized} unlocked=${s.unlocked} expires=${s.expiresAt || "n/a"}`;
    output.appendLine(msg);
    vscode.window.showInformationMessage(msg);
  } catch (err) {
    output.appendLine(String(err && err.message ? err.message : err));
    vscode.window.showErrorMessage(String(err && err.message ? err.message : err));
  }
}

async function workspaceOrigin(context) {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder || !vaultCore.gitRemote) return null;
  const remote = await vaultCore.gitRemote.getGitRemote(folder.uri.fsPath);
  if (!remote) return null;
  try {
    const raw = remote.url.startsWith("git@") ? `https://${remote.url.slice(4).replace(":", "/")}` : remote.url;
    const url = new URL(raw);
    if (remote.provider === "github" && url.hostname.toLowerCase() !== "github.com") return null;
    return { provider: remote.provider, repo: remote.repo, origin: `https://${url.host}` };
  } catch { return null; }
}

function gitlabOrigin(remote) {
  const url = new URL(remote?.provider === "gitlab" ? remote.origin : process.env.GITLAB_URL || "https://gitlab.com");
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("GITLAB_URL must be an HTTPS origin without credentials or a path.");
  }
  return url.origin;
}

function tokenKey(provider, origin) {
  return `vault.gitToken.${provider}.${origin}`;
}

async function manageGitTokens(context) {
  try {
    const remote = await workspaceOrigin(context);
    const choice = remote ? { label: remote.provider === "github" ? "GitHub" : "GitLab", provider: remote.provider } : await vscode.window.showQuickPick([
      { label: "GitHub", provider: "github" },
      { label: "GitLab", provider: "gitlab" },
    ], { placeHolder: "Choose a provider to manage its token" });
    if (!choice) return;
    const origin = choice.provider === "github" ? "https://github.com" : gitlabOrigin(remote);
    const key = tokenKey(choice.provider, origin);
    const exists = !!(await context.secrets.get(key));
    const action = await vscode.window.showQuickPick([
      { label: exists ? "Replace token" : "Store token", action: "store" },
      ...(exists ? [{ label: "Remove token", action: "delete" }] : []),
    ], { placeHolder: `Manage ${choice.label} token for ${origin}` });
    if (!action) return;
    if (action.action === "delete") {
      await context.secrets.delete(key);
      vscode.window.showInformationMessage(`${choice.label} token removed.`);
      return;
    }
    const token = await vscode.window.showInputBox({ title: `${choice.label} token for ${origin}`, prompt: "Paste an access token. It will be stored in VS Code Secret Storage.", password: true, ignoreFocusOut: true, validateInput: (value) => value.trim() ? null : "Enter a token." });
    if (token === undefined) return;
    await context.secrets.store(key, token.trim());
    vscode.window.showInformationMessage(`${choice.label} token stored securely.`);
  } catch (err) {
    vscode.window.showErrorMessage(`Could not manage Git token: ${err.message || String(err)}`);
  }
}

async function syncRemote(context, output, direction, item) {
  try {
    const vaultDir = resolveVaultDirPath(context);
    let ctx = makeCtx(context);
    const status = await ctx.getVaultStatus(vaultDir);
    if (!status.initialized) {
      vscode.window.showWarningMessage("Create a vault before syncing secrets.");
      return;
    }
    const remote = await workspaceOrigin(context);
    if (direction === "pull" && remote?.provider === "github") {
      vscode.window.showWarningMessage("GitHub does not expose secret values for pulling.");
      return;
    }
    let provider = remote?.provider || "gitlab";
    if (direction !== "pull" && !remote) {
      const choice = await vscode.window.showQuickPick([
        { label: "GitHub Actions secrets", provider: "github" },
        { label: "GitLab CI/CD variables", provider: "gitlab" },
      ], { placeHolder: direction === "check" ? "Choose a provider to compare" : "Choose where to push secrets" });
      if (!choice) return;
      provider = choice.provider;
    }
    const repo = await vscode.window.showInputBox({
      title: direction === "check" ? "Check secrets" : direction === "push" ? "Push secrets" : "Pull GitLab variables",
      prompt: provider === "github" ? "GitHub repository (owner/repo)" : "GitLab project ID or group/project",
      value: remote?.repo || "",
      placeHolder: provider === "github" ? "owner/repository" : "group/project or numeric project ID",
      validateInput: (value) => {
        const s = value.trim();
        if (provider === "github") return /^[^/\s]+\/[^/\s]+$/.test(s) ? null : "Enter owner/repository.";
        return /^(\d+|[^/\s]+(?:\/[^/\s]+)+)$/.test(s) ? null : "Enter a project ID or group/project.";
      },
    });
    if (repo === undefined) return;
    const origin = provider === "github" ? "https://github.com" : gitlabOrigin(remote);
    const defaultToken = provider === "github" ? "GITHUB_TOKEN" : "GITLAB_TOKEN";
    const storedToken = await context.secrets.get(tokenKey(provider, origin));
    const token = storedToken || process.env[defaultToken];
    if (!token?.trim()) {
      vscode.window.showWarningMessage(`No ${provider} token for ${origin}. Use Vault: Manage Git Tokens or set ${defaultToken} before starting Cursor.`);
      return;
    }
    const rt = runtimeForWorkspace(context);
    ctx = vaultCore.createVaultContext({ ...rt, env: { ...rt.env, [defaultToken]: token, ...(provider === "gitlab" ? { GITLAB_URL: origin } : {}) } });
    let name = item?.entryName;
    const entries = await ctx.getEntriesList(vaultDir);
    if (direction !== "pull" && !name) {
      if (!entries.length) { vscode.window.showWarningMessage("No vault entries to push."); return; }
      const selected = await vscode.window.showQuickPick(entries.map((e) => ({ label: e.name, description: formatPayloadHint(e.payload) })), { placeHolder: direction === "check" ? "Choose the vault entry to compare" : "Choose the vault entry to push" });
      if (!selected) return;
      name = selected.label;
    }
    if (direction === "pull") {
      name = await vscode.window.showInputBox({ prompt: "Vault entry to create or replace", value: "gitlab-env", validateInput: (value) => /^[A-Za-z0-9._-]+$/.test(value) ? null : "Use letters, numbers, dots, underscores or hyphens." });
      if (name === undefined) return;
    }
    if (direction === "check") {
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Vault: Comparing secrets" }, async () => {
        const options = await vaultOptions(status);
        const plaintext = await ctx.getEntryPlaintext(vaultDir, name, options);
        const local = vaultCore.envParser.parseEnvContent(plaintext);
        let remote;
        if (provider === "github") {
          const { owner, repo: repoName } = vaultCore.remoteGithub.parseRepo(repo.trim());
          remote = (await vaultCore.remoteGithub.listRepositorySecrets(owner, repoName, token)).map((key) => ({ key }));
        } else {
          const project = vaultCore.remoteGitlab.resolveProjectId(repo.trim());
          remote = await vaultCore.remoteGitlab.listProjectVariables(project, token, origin);
        }
        return compareSecrets(local, remote, provider);
      });
      if (!result.length) { vscode.window.showInformationMessage("No secrets found in the entry or project."); return; }
      const reviewed = await vscode.window.showQuickPick([
        { label: "$(cloud-upload) Continue to push…", description: "Review and confirm before updating remote values", push: true },
        ...result.map((row) => ({ label: row.name, description: row.status })),
      ], {
        title: `Comparison: ${name} ↔ ${repo.trim()}`,
        placeHolder: provider === "github" ? "GitHub values cannot be compared" : "Values are hidden",
        matchOnDescription: true,
      });
      if (!reviewed?.push) return;
      direction = "push";
    }
    const destination = provider === "github" ? "GitHub" : `GitLab (${origin})`;
    const message = direction === "push"
      ? `Push entries from “${name}” to ${destination} project ${repo.trim()}? Existing remote values may be replaced.`
      : `Pull variables from ${destination} project ${repo.trim()} into “${name}”? An existing entry will be replaced.`;
    const confirmed = await vscode.window.showWarningMessage(message, { modal: true }, direction === "push" ? "Push" : "Pull");
    if (confirmed !== (direction === "push" ? "Push" : "Pull")) return;
    const options = { ...await vaultOptions(status), vault: vaultDir, provider, repo: repo.trim(), name, _: [], log: (line) => output.append(line) };
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Vault: ${direction === "push" ? "Pushing secrets" : "Pulling variables"}` }, async () => {
      if (direction === "push") await ctx.pushSecretsCommand(options);
      else await ctx.pullSecretsCommand(options);
    });
    vscode.window.showInformationMessage(`Vault ${direction} completed. See the Vault output for details.`);
    await vscode.commands.executeCommand("vault.refresh");
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    if (message === "Cancelled") return;
    output.appendLine(message);
    vscode.window.showErrorMessage(`Vault sync failed: ${message}${direction === "push" ? " Some remote values may already have been updated." : ""}`);
  }
}

/**
 * Load vault entry to workspace (decrypt). With no argument, shows a Quick Pick of entries.
 * @param {vscode.ExtensionContext} context
 * @param {vscode.OutputChannel} output
 * @param {VaultTreeItem | undefined} item
 * @returns {Promise<void>}
 */
async function loadEntry(context, output, item) {
  const vaultDir = resolveVaultDirPath(context);
  const ctx = makeCtx(context);
  let entryName = item && item.entryName;

  if (!entryName) {
    const st = await ctx.getVaultStatus(vaultDir);
    if (!st.initialized) {
      vscode.window.showWarningMessage("Vault is not initialized.");
      return;
    }
    const entries = await ctx.getEntriesList(vaultDir);
    if (entries.length === 0) {
      vscode.window.showWarningMessage("No vault entries.");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      entries.map((e) => {
        const hint = formatPayloadHint(e.payload);
        return {
          label: e.name,
          description: hint || undefined,
          entryName: e.name,
        };
      }),
      { placeHolder: "Pick a vault entry to load (decrypt) into the workspace" }
    );
    if (!picked) {
      return;
    }
    entryName = picked.entryName;
  }

  await loadEntryByName(context, output, entryName);
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {vscode.OutputChannel} output
 * @param {string} entryName
 * @returns {Promise<void>}
 */
async function loadEntryByName(context, output, entryName) {
  const vaultDir = resolveVaultDirPath(context);
  const rt = runtimeForWorkspace(context);
  const ctx = makeCtx(context);
  try {
    const entries = await ctx.getEntriesList(vaultDir);
    const found = entries.find((e) => e.name === entryName);
    const targetName = found && found.payload && found.payload.sourceFile ? found.payload.sourceFile : ".env";
    const targetPath = vaultCore.resolvePathUnderBase(rt.cwd, targetName);
    const existing = await fs.lstat(targetPath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (existing && !existing.isFile()) throw new Error("Restore requires a regular file.");
    if (existing) {
      const answer = await vscode.window.showWarningMessage(
        `Overwrite ${targetPath} with ${entryName}?`, { modal: true }, "Overwrite"
      );
      if (answer !== "Overwrite") return;
    }
    const options = found?.payload.version === 1
      ? { promptSecret: () => promptSecret("Legacy entry passphrase") }
      : await vaultOptions(await ctx.getVaultStatus(vaultDir));
    if (vscode.workspace.textDocuments.some((doc) => doc.uri.fsPath === targetPath && doc.isDirty)) {
      throw new Error("Save or discard your edits before restoring this file.");
    }
    await ctx.loadEntryToPath(vaultDir, entryName, targetPath, { ...options, force: !!existing });
    output.appendLine(`Loaded ${entryName} → ${targetPath}`);
    vscode.window.showInformationMessage(`Loaded ${entryName}`);
    await vscode.commands.executeCommand("vault.refresh");
  } catch (err) {
    output.appendLine(String(err && err.message ? err.message : err));
    vscode.window.showErrorMessage(String(err && err.message ? err.message : err));
  }
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {vscode.OutputChannel} output
 */
async function saveActiveFile(context, output) {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.isUntitled) {
    vscode.window.showWarningMessage("Save the file to disk first, then run again.");
    return;
  }
  if (editor.document.isDirty && !(await editor.document.save())) return;
  await saveFilePathToVault(context, output, editor.document.uri.fsPath);
}

/**
 * Encrypt a workspace file into the vault. From the palette (no argument), Quick Pick a file.
 * @param {vscode.ExtensionContext} context
 * @param {vscode.OutputChannel} output
 * @param {VaultTreeItem | vscode.Uri | undefined} item
 * @returns {Promise<void>}
 */
async function encryptFile(context, output, item) {
  let fsPath;
  if (vscode.Uri.isUri(item)) {
    fsPath = item.fsPath;
  } else if (item && item.envUri) {
    fsPath = item.envUri.fsPath;
  } else {
    const FILE_EXT = vaultCore.constants.FILE_EXT;
    const uris = await findWorkspaceEnvUris(context, FILE_EXT);
    let picked;
    if (uris.length > 0) {
      picked = await vscode.window.showQuickPick(
        [
          ...uris.map((uri) => ({ label: vscode.workspace.asRelativePath(uri), description: uri.fsPath, uri })),
          { label: "$(folder-opened) Browse for another file…", browse: true },
        ],
        { placeHolder: "Pick a file to encrypt into the vault", matchOnDescription: true }
      );
      if (!picked) return;
    }
    if (!picked || picked.browse) {
      const dlg = await vscode.window.showOpenDialog({
        canSelectMany: false,
        openLabel: "Encrypt into vault",
        filters: {
          "Env and text": ["env", "txt"],
          "All files": ["*"],
        },
      });
      if (!dlg || !dlg[0]) {
        return;
      }
      fsPath = dlg[0].fsPath;
    } else {
      fsPath = picked.uri.fsPath;
    }
  }
  await saveFilePathToVault(context, output, fsPath);
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {vscode.OutputChannel} output
 * @param {string} fsPath
 * @returns {Promise<void>}
 */
async function saveFilePathToVault(context, output, fsPath) {
  const document = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === fsPath && doc.isDirty);
  if (document && !(await document.save())) return;
  const vaultDir = resolveVaultDirPath(context);
  const ctx = makeCtx(context);
  const stBefore = await ctx.getVaultStatus(vaultDir);
  const base = path.basename(fsPath).replace(/[^a-zA-Z0-9._-]+/g, "-") || "env";
  const input = await vscode.window.showInputBox({
      prompt: "Entry name in vault (encrypt)",
      value: base,
  });
  if (input === undefined) return;
  const entryName = vaultCore.entries.sanitizeEntryName(input || base);
  try {
    await ctx.saveFileToVault(vaultDir, fsPath, entryName, {
      ...await vaultOptions(stBefore),
      force: false,
      remove: false,
    });
    output.appendLine(`Saved ${entryName} from ${fsPath}`);
    vscode.window.showInformationMessage(`Encrypted and saved as “${entryName}” in vault`);
    await vscode.commands.executeCommand("vault.refresh");
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (msg.includes("already exists") || msg.toLowerCase().includes("force")) {
      const confirm = await vscode.window.showWarningMessage(
        `Vault entry "${entryName}" already exists. Overwrite?`,
        { modal: true },
        "Overwrite"
      );
      if (confirm !== "Overwrite") {
        return;
      }
      try {
        const stNow = await ctx.getVaultStatus(vaultDir);
        await ctx.saveFileToVault(vaultDir, fsPath, entryName, {
          ...await vaultOptions(stNow),
          force: true,
          remove: false,
        });
        output.appendLine(`Saved ${entryName} from ${fsPath} (overwrite)`);
        vscode.window.showInformationMessage(`Encrypted and overwrote “${entryName}” in vault`);
        await vscode.commands.executeCommand("vault.refresh");
      } catch (err2) {
        output.appendLine(String(err2 && err2.message ? err2.message : err2));
        vscode.window.showErrorMessage(String(err2 && err2.message ? err2.message : err2));
      }
      return;
    }
    output.appendLine(msg);
    vscode.window.showErrorMessage(msg);
  }
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {vscode.OutputChannel} output
 * @param {VaultTreeItem | undefined} item
 */
async function deleteEntry(context, output, item) {
  const name = item && item.entryName;
  if (!name) {
    vscode.window.showWarningMessage("Select a vault entry.");
    return;
  }
  const confirm = await vscode.window.showWarningMessage(`Delete vault entry "${name}"?`, { modal: true }, "Delete");
  if (confirm !== "Delete") {
    return;
  }
  const vaultDir = resolveVaultDirPath(context);
  try {
    await makeCtx(context).deleteEntryByName(vaultDir, name);
    output.appendLine(`Deleted ${name}`);
    vscode.window.showInformationMessage(`Deleted ${name}`);
    await vscode.commands.executeCommand("vault.refresh");
  } catch (err) {
    output.appendLine(String(err && err.message ? err.message : err));
    vscode.window.showErrorMessage(String(err && err.message ? err.message : err));
  }
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
};
