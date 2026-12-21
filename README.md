# vault

`vault` is a local-first CLI for securely saving and restoring secret files (commonly `.env`) with a vault-level passphrase + TOTP model. Shared cryptography and file logic live in **`@vault/core`**; this repo is an **npm workspace** with the CLI, core library, and an optional **VS Code** extension.

## Why

Many developers remove inactive repos to keep machines clean, then lose time recreating local secret files. `vault` lets you encrypt those files and restore them later without storing plaintext in git.

## Features

- Vault-level security model: one passphrase + one TOTP seed per vault.
- AES-256-GCM encrypted entries with metadata (`sourceFile`, `sourceDir`, timestamp).
- Short-lived unlock sessions (default 10 minutes).
- Interactive searchable selection for `load` and `delete` (by entry, filename, or source folder).
- Legacy read compatibility for v1 encrypted entries.
- Push to **GitHub Actions** secrets / **GitLab CI** variables (GitHub encryption uses libsodium sealed boxes).

## Monorepo layout

- `packages/core` — **`@vault/core`** (library used by CLI and editor).
- `packages/cli` — **`vault-cli`** (`vault` binary, TUI, prompts).
- `packages/vscode-extension` — **`vault-vscode`** (Activity Bar view, commands; uses `@vault/core` only).

## Install (CLI)

From the repository root:

```bash
npm install
npm link -w vault-cli
vault help
```

Or run without global link:

```bash
npx -w vault-cli vault help
```

## Core Commands

```bash
vault save <filename> [--remove]
vault load
vault list
vault delete
vault unlock
vault lock
vault status
vault set-vault --vault <dir> [--ttl <seconds>]
vault show-config
vault tui [--vault <dir>]
```

## TUI

Run `vault tui` for an interactive terminal UI:

- **Entry list**: Arrow keys or j/k to move, type to filter by name/file/dir.
- **L** Load selected entry into current directory (prompts for unlock if vault is locked).
- **D** Delete selected entry (confirm with y/n).
- **S** Save a file into the vault (form: path, entry name, remove source, use TOTP yes/no).
- **U** Unlock vault (passphrase; TOTP only if the vault was created with TOTP).
- **K** Lock vault.
- **C** View/edit config (default vault path, unlock TTL).
- **P** Push/Pull remote: sync vault entry to GitHub Actions secrets or GitLab CI variables (form: provider, repo, entry name, direction, optional token env). Backup is created by default.
- **/** Start filter; **Esc** back or clear filter; **q** quit.

Requires a TTY.

## VS Code extension

The `vault-vscode` workspace package adds a **Vault** icon to the **Activity Bar** (left strip) with a tree: **Workspace env files** (plaintext `**/.env*`, excluding `*.env.enc.json`) and **Vault entries (encrypted)**, with short labels that link plaintext rows to vault metadata when possible. Encrypt from a file row or the command palette; load (decrypt) from an entry row or the palette. Open a folder/workspace so the vault path resolves.

VS Code installs extensions from a **`.vsix`** archive (ZIP with `extension.vsixmanifest`, `extension/package.json`, and your `main` bundle). This repo builds that format with **`@vscode/vsce`**:

```bash
npm install
npm run package:ext
```

This writes `packages/vscode-extension/vault-vscode-<version>.vsix`. Install it with **Install from VSIX…** in the Extensions view, or:

```bash
code --install-extension packages/vscode-extension/vault-vscode-0.2.3.vsix
```

(Adjust the filename to match the version in `packages/vscode-extension/package.json`.)

## Typical Flow

1. Set a default vault once:

```bash
vault set-vault --vault ~/Documents/mac-provision/vault --ttl 600
```

2. Save a file (first save initializes passphrase; add `--no-totp` to skip TOTP):

```bash
vault save /path/to/repo/.env --remove
vault save /path/to/repo/.env --remove --no-totp   # passphrase only
```

3. Restore when needed:

```bash
vault load
```

## Push / Pull remote (GitHub Actions & GitLab CI)

Sync vault entry key/value pairs to **GitHub Actions repository secrets** or **GitLab CI/CD variables**. Backups are created by default before each push or pull; use `--no-backup` to skip.

**Push** (vault → remote):

```bash
export GITHUB_TOKEN='...'   # or GITLAB_TOKEN for GitLab
vault push-secrets --provider github --repo owner/repo --name my-env
vault push-secrets --provider gitlab --repo 12345 --name my-env --no-backup
```

**Pull** (GitLab only; GitHub does not expose secret values via API):

```bash
export GITLAB_TOKEN='...'
vault pull-secrets --provider gitlab --repo group/project --name gitlab-env
```

GitLab updates preserve existing masking and protection settings. Pulls stop if multiple scopes share a key or a value is unavailable.

Token can be overridden with `--token-env VAR`. GitLab base URL defaults to `https://gitlab.com`; set `GITLAB_URL` or `--gitlab-url` for self-hosted.

### Backups

- **Before push**: a copy of the vault entry (encrypted) is written under `vault/backups/push/<timestamp>/`.
- **Before pull**: if an existing vault entry would be overwritten, it is copied to `vault/backups/pull/<timestamp>/`; otherwise a key-list snapshot is saved as `remote-snapshot.json`.
- Backups are stored inside the vault directory. Prune old backups manually if needed. Do not commit backups that contain the only copy of critical data without a separate retention policy.

## Non-interactive Use

```bash
export ENV_PULL_PASS='your-passphrase'
export ENV_PULL_TOTP='123456'

vault unlock --passphrase-env ENV_PULL_PASS --totp-env ENV_PULL_TOTP --ttl 600
vault save /path/to/repo/.env my-api --remove
```

## Security Notes

- Encrypted vault files are suitable for committing to git.
- Do not commit plaintext secret files.
- Session files contain the DEK and are protected by file permissions; protect the config/session directory like the vault.
- The vault assumes the vault directory is trusted (no integrity signing).
- See [`SECURITY.md`](SECURITY.md) for threat model and operational guidance.

## Development

```bash
npm install
npm run lint --workspaces --if-present
npm test
npm run build -w vault-vscode
npm run package:ext
```

Architecture details: [`docs/architecture.md`](docs/architecture.md)

## License

MIT (`LICENSE`)
