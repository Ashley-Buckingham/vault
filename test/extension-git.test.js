const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

test("Git token storage and sync use provider-scoped secret without modifying process.env", async () => {
  const commands = {};
  const saved = new Map();
  const calls = [];
  const noop = () => {};
  let inputs = [];
  let picks = [];
  let remote = null;
  let inputOptions = [];
  const vscode = {
    TreeItem: class {}, EventEmitter: class { fire() {} }, RelativePattern: class {},
    workspace: {
      workspaceFolders: [], textDocuments: [], getConfiguration: () => ({ get: () => "" }),
      onDidChangeConfiguration: noop, onDidChangeWorkspaceFolders: noop,
      createFileSystemWatcher: () => ({ onDidChange: noop, onDidCreate: noop, onDidDelete: noop, dispose: noop }),
    },
    commands: { registerCommand: (name, fn) => { commands[name] = fn; }, executeCommand: async () => {} },
    ProgressLocation: { Notification: 1 },
    window: {
      createOutputChannel: () => ({ append: noop, appendLine: noop }), registerTreeDataProvider: noop,
      showQuickPick: async () => picks.shift(), showInputBox: async (options) => { inputOptions.push(options); return inputs.shift(); },
      showWarningMessage: async () => "Push", showInformationMessage: noop, showErrorMessage: assert.fail,
      withProgress: async (_, fn) => fn(),
    },
  };
  const core = { gitRemote: { getGitRemote: async () => remote }, createVaultContext: (runtime) => ({
    resolveVaultDir: () => "/tmp/vault", getVaultStatus: async () => ({ initialized: true }),
    getEntriesList: async () => [{ name: "env", payload: {} }],
    pushSecretsCommand: async (options) => calls.push({ runtime, options }),
  }) };
  const original = Module._load;
  try {
    Module._load = function (name, ...args) {
      if (name === "vscode") return vscode;
      if (name === "@vault/core") return core;
      return original.call(this, name, ...args);
    };
    const extensionPath = require.resolve("../packages/vscode-extension/src/extension");
    delete require.cache[extensionPath];
    require(extensionPath).activate({ subscriptions: [], secrets: {
      get: async (key) => saved.get(key), store: async (key, value) => saved.set(key, value), delete: async (key) => saved.delete(key),
    } });
  } finally { Module._load = original; }
  picks = [{ label: "GitHub", provider: "github" }, { action: "store" }];
  inputs = [" fixture-token "];
  await commands["vault.manageTokens"]();
  assert.equal(saved.get("vault.gitToken.github.https://github.com"), "fixture-token");
  const prior = process.env.GITHUB_TOKEN;
  picks = [{ provider: "github" }, { label: "env" }];
  inputs = ["owner/repo"];
  await commands["vault.pushSecrets"]();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].runtime.env.GITHUB_TOKEN, "fixture-token");
  assert.equal(process.env.GITHUB_TOKEN, prior);
  assert.equal(JSON.stringify(calls[0].options).includes("fixture-token"), false);
  vscode.workspace.workspaceFolders = [{ uri: { fsPath: "/tmp/project" } }];
  remote = { provider: "github", repo: "detected/project", url: "git@github.com:detected/project.git" };
  inputOptions = [];
  picks = [{ label: "env" }];
  inputs = ["detected/project"];
  await commands["vault.pushSecrets"]();
  assert.equal(inputOptions[0].value, "detected/project");
  assert.equal(calls[1].options.repo, "detected/project");
  assert.equal(calls[1].options.provider, "github");
  remote = null;
  vscode.workspace.workspaceFolders = [];
  picks = [{ label: "GitHub", provider: "github" }, { action: "delete" }];
  await commands["vault.manageTokens"]();
  assert.equal(saved.size, 0);
});
