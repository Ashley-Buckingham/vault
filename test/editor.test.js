const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { totp } = require("@vault/core");

test("editor creates a TOTP vault, respects cancellation and unlocks on restore", async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vault-editor-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  process.env.ENV_PULL_CONFIG = path.join(root, "config.json");
  const file = path.join(root, ".env");
  const commands = {};
  let seed, overwrite, codes = 0;
  const noop = () => {};
  const vscode = {
    TreeItem: class {}, EventEmitter: class { fire() {} }, RelativePattern: class {},
    workspace: {
      workspaceFolders: [{ uri: { fsPath: root } }], textDocuments: [],
      getConfiguration: () => ({ get: () => "vault" }), onDidChangeConfiguration: noop, onDidChangeWorkspaceFolders: noop,
      createFileSystemWatcher: () => ({ onDidChange: noop, onDidCreate: noop, onDidDelete: noop }),
    },
    commands: {
      registerCommand: (name, fn) => { commands[name] = fn; },
      executeCommand: (name) => commands[name]?.(),
    },
    window: {
      activeTextEditor: { document: { uri: { fsPath: file } } },
      createOutputChannel: () => ({ appendLine: noop }), registerTreeDataProvider: noop,
      showInformationMessage: noop, showErrorMessage: assert.fail,
      showQuickPick: choices => choices[0], showWarningMessage: () => overwrite,
      showInputBox: ({ prompt, value }) => {
        if (value) return value;
        if (/passphrase/i.test(prompt)) return "fixture";
        seed ||= prompt.match(/[A-Z2-7]{20,}/)[0];
        codes++;
        return totp.generateTotpCode(seed, Math.floor(Date.now() / 1000));
      },
    },
  };
  const load = Module._load;
  try {
    Module._load = function (name, ...args) {
      return name === "vscode" ? vscode : load.call(this, name, ...args);
    };
    require("../packages/vscode-extension/src/extension").activate({ subscriptions: [] });
  } finally {
    Module._load = load;
  }
  await fs.writeFile(file, "original");
  await commands["vault.saveActiveFile"]();
  await commands["vault.lock"]();
  await fs.writeFile(file, "local edits");
  const restore = () => commands["vault.loadEntry"]({ entryName: ".env" });
  await restore();
  assert.equal(await fs.readFile(file, "utf8"), "local edits");
  overwrite = "Overwrite";
  await restore();
  assert.equal(await fs.readFile(file, "utf8"), "original");
  assert.equal(codes, 2);
});
