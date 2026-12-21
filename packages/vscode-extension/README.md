# Vault (VS Code extension)

Browse vault status, **workspace env files**, and **vault entries** from the **Vault** side bar (Activity Bar). Uses the shared `@vault/core` library (bundled into the extension; no separate CLI install required).

## Tree layout

- **Status** — **not initialized** (no `vault.json` yet) with a short hint, or **locked** / **unlocked** once the vault exists.
- **Workspace env files** — plaintext files matching `**/.env*` (up to 100 matches, `node_modules` excluded). Files whose names end in `.env.enc.json` are omitted (ciphertext blobs, not editable env text in this list).
- **Vault entries (encrypted)** — entries stored under your vault directory as `*.env.enc.json`.

### Linking plaintext to entries

When you save a file into the vault, `@vault/core` records **basename** and **parent folder name** (`sourceFile` / `sourceDir`). The tree uses that to show:

- On a workspace file: `vault: <entryName>` when a matching entry exists, or `no vault entry`.
- On a vault entry: `plaintext in workspace` when a workspace file matches the same metadata, or a short `from folder/file` hint when not.

If two different paths share the same parent folder name and filename, pairing can be ambiguous (same limitation as metadata-only matching).

## Actions

- **First-time / not initialized:** use the **Create vault** button in the view title, or click **status: not initialized** / **Create vault (encrypt first file…)** in the tree. Pick a workspace file (Quick Pick) or choose any file in a dialog if there are no `**/.env*` matches. Choose passphrase with TOTP or passphrase only. For TOTP, add the displayed key to your authenticator and verify a code. **Unlock** / **Lock** show only after the vault exists.
- **Encrypt:** right‑click a workspace env row → **Encrypt file to vault**, or **Vault: Encrypt file to vault** / **Vault: Save active file to vault** from the Command Palette. If an entry name already exists, you can confirm **Overwrite**.
- **Explorer:** right-click a file in VS Code's Explorer to encrypt it. The file picker also offers **Browse for another file** when workspace env files are listed. Open Vault settings from the view's menu or the Command Palette.
- **Decrypt / load:** right‑click a vault entry → **Load entry (decrypt to workspace)**, or **Vault: Load entry (decrypt to workspace)** from the Command Palette to pick an entry. Locked vaults prompt for credentials. Confirm before replacing an existing file and save or discard pending edits first.
- **Open:** click a workspace env row or **Vault: Open env file** — opens the file in the editor.
- **Refresh** — always in the title bar; **Unlock** appears when the vault is locked and **Lock** when it is unlocked. Saving the active file first saves pending editor changes.

## Where is the panel?

After install, click the **Vault** icon in the **left Activity Bar**. You need a **folder/workspace open** for paths and `vault.path` to resolve sensibly.

## Install from a VSIX

From the monorepo root:

```bash
npm install
npm run package -w vault-vscode
```

Install in VS Code: Extensions → `…` → **Install from VSIX…**, or:

```bash
code --install-extension packages/vscode-extension/vault-vscode-0.2.3.vsix
```

(Adjust the filename to match `version` in `packages/vscode-extension/package.json`.)

## GitHub and GitLab sync

Open the **Git Sync** section in the Vault sidebar for push, pull, and token management. You can also use the Command Palette or right-click an entry to push it. Create a vault before syncing. Choose the project and entry, then confirm the operation. Push can replace remote values; pull can replace a local entry. Backups remain enabled. A push may partially complete if the remote API fails.

The first workspace folder's Git `origin` selects GitHub or GitLab and prefills the project. GitHub shows check and push actions; GitLab also shows pull. With no recognized origin, select a provider and project manually. For self-hosted GitLab, a recognized origin determines the HTTPS API server and token scope; otherwise `GITLAB_URL` selects it. GitHub Enterprise is not supported by the GitHub API integration.

Use **Check Differences** to compare an entry with a remote project without changing either side. The results show key names and statuses, never values. GitLab comparisons identify matching or different values and flag multiple environment scopes. GitHub only exposes secret names, so existing values cannot be compared. Remote-only entries are not removed by a push. Results are a snapshot and may change before a later push.

Choose **Manage Git Tokens** in Git Sync or from Vault settings to paste, replace, or remove a token. Tokens are stored in VS Code Secret Storage, separate from settings, per provider and GitLab server. Stored tokens take precedence over `GITHUB_TOKEN` or `GITLAB_TOKEN` in Cursor's environment. The token must have appropriate project permissions. For self-hosted GitLab, set `GITLAB_URL` to its HTTPS origin before launching Cursor. GitHub secret values cannot be pulled back.

## Settings

- **`vault.path`**: Optional vault directory override, relative to the first workspace folder or an absolute path. When empty, Vault's normal resolution applies: `ENV_PULL_VAULT`, the configured default, a manifest in the workspace root, or the `vault` directory. Vault's configured session TTL also applies.

## Build

`vscode:prepublish` runs `esbuild` to produce `dist/extension.js`. Packaging with `vsce` runs that automatically.
