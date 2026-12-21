const test = require("node:test");
const assert = require("node:assert/strict");
const { compareSecrets } = require("../packages/vscode-extension/src/sync-diff");

test("comparison shows statuses without exposing secret values", () => {
  const local = { keys: ["SAME", "CHANGED", "LOCAL", "SCOPED"], env: { SAME: "private-a", CHANGED: "private-b", LOCAL: "private-c", SCOPED: "private-d" } };
  const remote = [{ key: "SAME", value: "private-a" }, { key: "CHANGED", value: "private-e" }, { key: "REMOTE", value: "private-f" }, { key: "SCOPED", value: "one" }, { key: "SCOPED", value: "two" }];
  const result = Object.fromEntries(compareSecrets(local, remote, "gitlab").map((row) => [row.name, row.status]));
  assert.equal(result.SAME, "Values match");
  assert.equal(result.CHANGED, "Values differ");
  assert.match(result.LOCAL, /Vault only/);
  assert.match(result.REMOTE, /Remote only/);
  assert.match(result.SCOPED, /Multiple/);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  assert.match(compareSecrets(local, [{ key: "SAME" }], "github").find((row) => row.name === "SAME").status, /cannot be compared/);
});
