"use strict";

const https = require("node:https");
const http = require("node:http");
const { URL } = require("node:url");

const DEFAULT_GITLAB_BASE = "https://gitlab.com";

/**
 * Resolve token from options (--token-env VAR) or default GITLAB_TOKEN env.
 * @param {object} options - CLI options.
 * @returns {string} Token.
 */
function resolveToken(options, processEnv = process.env) {
  const envVar = options["token-env"] || "GITLAB_TOKEN";
  const token = processEnv[envVar];
  if (!token || typeof token !== "string" || !token.trim()) {
    throw new Error(`GitLab token required. Set ${envVar} or use --token-env <ENV_VAR>.`);
  }
  return token.trim();
}

/**
 * Parse GitLab base URL from options or env.
 * @param {object} options - CLI options (--gitlab-url).
 * @returns {string} Base URL (no trailing slash).
 */
function resolveBaseUrl(options, processEnv = process.env) {
  const url = options["gitlab-url"] || processEnv.GITLAB_URL || DEFAULT_GITLAB_BASE;
  const u = new URL(url);
  return `${u.protocol}//${u.host}`;
}

/**
 * Resolve project ID: numeric or encoded path (e.g. group%2Fproject).
 * @param {string} repo - Project ID or "group/project" slug.
 * @returns {string} Encoded project ID for API.
 */
function resolveProjectId(repo) {
  const s = String(repo).trim();
  if (/^\d+$/.test(s)) return s;
  return encodeURIComponent(decodeURIComponent(s));
}

/**
 * HTTP(S) request to GitLab API.
 * @param {string} baseUrl - e.g. https://gitlab.com
 * @param {string} path - e.g. /api/v4/projects/1/variables
 * @param {string} token - PRIVATE-TOKEN.
 * @param {string} [method] - HTTP method.
 * @param {object} [body] - JSON body for POST/PUT.
 * @returns {Promise<object>} Parsed JSON response.
 */
function gitlabRequest(baseUrl, path, token, method = "GET", body = undefined, onHeaders) {
  return new Promise((resolve, reject) => {
    const u = new URL(path.startsWith("http") ? path : baseUrl + path);
    const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
    const opts = {
      hostname: u.hostname,
      port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers: {
        "PRIVATE-TOKEN": token,
        "Content-Type": "application/json",
        "User-Agent": "vault-cli",
      },
    };
    if (bodyStr !== undefined) {
      opts.headers["Content-Length"] = Buffer.byteLength(bodyStr, "utf8");
    }

    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let data;
        try {
          data = raw ? JSON.parse(raw) : {};
        } catch {
          return reject(new Error(`GitLab API invalid JSON: ${raw.slice(0, 200)}`));
        }
        if (res.statusCode >= 400) {
          const msg = data.message || data.error || `HTTP ${res.statusCode}`;
          const err = new Error(`GitLab API: ${msg}`);
          err.statusCode = res.statusCode;
          return reject(err);
        }
        if (onHeaders) onHeaders(res.headers);
        resolve(data);
      });
    });
    req.on("error", reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

/**
 * List project CI/CD variables. Values may be masked in response.
 * @param {string} projectId - Encoded project ID.
 * @param {string} token - GitLab token.
 * @param {string} baseUrl - GitLab base URL.
 * @returns {Promise<Array<{ key: string, value?: string, masked?: boolean }>>}
 */
async function listProjectVariables(projectId, token, baseUrl) {
  const variables = [];
  let page = 1;
  while (true) {
    let next;
    const path = `/api/v4/projects/${projectId}/variables?per_page=100&page=${page}`;
    const data = await gitlabRequest(baseUrl, path, token, "GET", undefined, (headers) => {
      next = headers["x-next-page"];
    });
    if (!Array.isArray(data)) throw new Error("Invalid GitLab variable list.");
    variables.push(...data);
    if (next === "" || (next == null && data.length < 100)) return variables;
    const nextPage = next == null ? page + 1 : Number(next);
    if (!Number.isSafeInteger(nextPage) || nextPage <= page) {
      throw new Error("Invalid GitLab pagination.");
    }
    page = nextPage;
  }
}

/**
 * Create or update a project variable. GitLab API uses PUT to update by key.
 * @param {string} projectId - Encoded project ID.
 * @param {string} key - Variable name.
 * @param {string} value - Plaintext value.
 * @param {string} token - GitLab token.
 * @param {string} baseUrl - GitLab base URL.
 * @param {object} [opts] - { masked: boolean, protected: boolean }
 */
async function setProjectVariable(projectId, key, value, token, baseUrl, opts = {}) {
  const body = { value };
  for (const flag of ["masked", "protected"]) {
    if (typeof opts[flag] === "boolean") body[flag] = opts[flag];
  }
  const putPath = `/api/v4/projects/${projectId}/variables/${encodeURIComponent(key)}`;
  try {
    await gitlabRequest(baseUrl, putPath, token, "PUT", body);
  } catch (err) {
    if (err.statusCode === 404) {
      const createPath = `/api/v4/projects/${projectId}/variables`;
      await gitlabRequest(baseUrl, createPath, token, "POST", { key, ...body });
    } else {
      throw err;
    }
  }
}

/**
 * Get one variable value (by key). GitLab returns value in response.
 * @param {string} projectId - Encoded project ID.
 * @param {string} key - Variable key.
 * @param {string} token - GitLab token.
 * @param {string} baseUrl - GitLab base URL.
 * @returns {Promise<string|null>} Value or null if not found.
 */
async function getProjectVariable(projectId, key, token, baseUrl) {
  const path = `/api/v4/projects/${projectId}/variables/${encodeURIComponent(key)}`;
  try {
    const data = await gitlabRequest(baseUrl, path, token);
    return data.value != null ? String(data.value) : null;
  } catch (err) {
    if (err.message && err.message.includes("404")) return null;
    throw err;
  }
}

module.exports = {
  resolveToken,
  resolveBaseUrl,
  resolveProjectId,
  listProjectVariables,
  setProjectVariable,
  getProjectVariable,
  DEFAULT_GITLAB_BASE,
};
