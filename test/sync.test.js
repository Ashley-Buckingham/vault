const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const gitlab = require("../packages/core/src/remote-gitlab");
const { envParser, backup, createVaultContext } = require("@vault/core");

test("GitLab pull reads every page and push preserves settings and values", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-sync-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const writes = [];
  const value = 'a\\n\\folder"\r\n';
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (!url.pathname.startsWith("/api/v4/projects/group%2Frepo/variables")) {
      res.writeHead(400).end("{}");
      return;
    }
    if (req.method === "GET") {
      const first = url.searchParams.get("page") === "1";
      res.setHeader("x-next-page", first ? "2" : "");
      res.end(JSON.stringify([{ key: first ? "A" : "B", value }]));
      return;
    }
    let raw = "";
    for await (const part of req) raw += part;
    writes.push([req.method, url.pathname.split("/").pop(), JSON.parse(raw)]);
    res.end("{}");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const ctx = createVaultContext({ cwd: root, homedir: root, env: {
    GITLAB_TOKEN: "fixture", GITLAB_URL: "http://127.0.0.1:" + server.address().port,
  } });
  const opts = { provider: "gitlab", repo: "group%2Frepo", name: "demo", noTotp: true, passphrase: "fixture" };
  await ctx.pullSecretsCommand(opts);
  await ctx.pushSecretsCommand({ ...opts, repo: "group/repo" });
  assert.deepEqual(writes, [["PUT", "A", { value }], ["PUT", "B", { value }]]);
});

test("simultaneous backups retain distinct copies", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vault-backup-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "entry");
  await fs.writeFile(source, "fixture");
  const paths = await Promise.all([1, 2].map(() => backup.backupBeforePush(root, source, "entry")));
  assert.notEqual(paths[0].backupPath, paths[1].backupPath);
});
