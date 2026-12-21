"use strict";

const https = require("node:https");
const http = require("node:http");

const GITHUB_API = "api.github.com";

/**
 * Resolve token from options (--token-env VAR) or default GITHUB_TOKEN env.
 * @param {object} options - CLI options.
 * @returns {string} Token.
 */
function resolveToken(options, processEnv = process.env) {
  const envVar = options["token-env"] || "GITHUB_TOKEN";
  const token = processEnv[envVar];
  if (!token || typeof token !== "string" || !token.trim()) {
    throw new Error(`GitHub token required. Set ${envVar} or use --token-env <ENV_VAR>.`);
  }
  return token.trim();
}

/**
 * Parse owner/repo from repo slug.
 * @param {string} repo - e.g. "owner/repo".
 * @returns {{ owner: string, repo: string }}
 */
function parseRepo(repo) {
  const parts = String(repo).trim().split("/").filter(Boolean);
  if (parts.length !== 2) {
    throw new Error("--repo must be owner/repo (e.g. myorg/my-repo).");
  }
  return { owner: parts[0], repo: parts[1] };
}

/**
 * HTTPS request to GitHub API.
 * @param {string} host - Hostname.
 * @param {string} path - Path with query.
 * @param {string} token - Bearer token.
 * @param {string} [method] - HTTP method.
 * @param {object} [body] - JSON body for POST/PUT.
 * @returns {Promise<object>} Parsed JSON response.
 */
function githubRequest(host, path, token, method = "GET", body = undefined) {
  return new Promise((resolve, reject) => {
    const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
    const opts = {
      host,
      path,
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "vault-cli",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    };
    if (bodyStr !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.headers["Content-Length"] = Buffer.byteLength(bodyStr, "utf8");
    }

    const req = (host === "localhost" ? http : https).request(opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let data;
        try {
          data = raw ? JSON.parse(raw) : {};
        } catch {
          return reject(new Error(`GitHub API invalid JSON: ${raw.slice(0, 200)}`));
        }
        if (res.statusCode >= 400) {
          const msg = data.message || data.error || `HTTP ${res.statusCode}`;
          return reject(new Error(`GitHub API: ${msg}`));
        }
        resolve(data);
      });
    });
    req.on("error", reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

/**
 * Get repository public key for encrypting secrets.
 * @param {string} owner - Repo owner.
 * @param {string} repo - Repo name.
 * @param {string} token - GitHub token.
 * @returns {Promise<{ key_id: string, key: string }>}
 */
async function getRepositoryPublicKey(owner, repo, token) {
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/secrets/public-key`;
  const data = await githubRequest(GITHUB_API, path, token);
  if (!data.key_id || !data.key) {
    throw new Error("GitHub API did not return public key.");
  }
  return { key_id: data.key_id, key: data.key };
}

/**
 * Encrypt secret value with GitHub's public key using libsodium sealed box.
 * @param {string} plaintext - Secret value.
 * @param {string} publicKeyBase64 - Base64 public key from GitHub.
 * @returns {Promise<string>} Base64 encrypted value.
 */
async function encryptSecret(plaintext, publicKeyBase64) {
  const sodium = require("libsodium-wrappers");
  await sodium.ready;
  const key = Buffer.from(publicKeyBase64, "base64");
  if (key.length !== sodium.crypto_box_PUBLICKEYBYTES) {
    throw new Error("Invalid GitHub public key length.");
  }
  const message = Buffer.from(plaintext, "utf8");
  const sealed = sodium.crypto_box_seal(message, key);
  return Buffer.from(sealed).toString("base64");
}

/**
 * Create or update a repository secret.
 * @param {string} owner - Repo owner.
 * @param {string} repo - Repo name.
 * @param {string} secretName - Secret name (e.g. ENV_API_KEY).
 * @param {string} secretValue - Plaintext value.
 * @param {string} token - GitHub token.
 */
async function setRepositorySecret(owner, repo, secretName, secretValue, token) {
  const { key_id, key } = await getRepositoryPublicKey(owner, repo, token);
  const encrypted_value = await encryptSecret(secretValue, key);
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/secrets/${encodeURIComponent(secretName)}`;
  await githubRequest(GITHUB_API, path, token, "PUT", {
    encrypted_value,
    key_id,
  });
}

/**
 * List repository secret names (values are not exposed by API).
 * @param {string} owner - Repo owner.
 * @param {string} repo - Repo name.
 * @param {string} token - GitHub token.
 * @returns {Promise<string[]>} Secret names.
 */
async function listRepositorySecrets(owner, repo, token) {
  const names = [];
  for (let page = 1; ; page++) {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/secrets?per_page=100&page=${page}`;
    const data = await githubRequest(GITHUB_API, path, token);
    if (!Array.isArray(data.secrets)) throw new Error("Invalid GitHub secret list.");
    names.push(...data.secrets.map((s) => s.name));
    if (data.secrets.length < 100 || (Number.isInteger(data.total_count) && names.length >= data.total_count)) return names;
  }
}

module.exports = {
  resolveToken,
  parseRepo,
  getRepositoryPublicKey,
  setRepositorySecret,
  listRepositorySecrets,
  GITHUB_API,
};
