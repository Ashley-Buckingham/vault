"use strict";

const { execSync } = require("node:child_process");
const path = require("node:path");

/**
 * Get the origin remote URL from the git repo that contains dir.
 * @param {string} [dir] - Directory to run git from (default process.cwd()).
 * @returns {Promise<{ provider: 'github'|'gitlab', repo: string, url: string }|null>} Parsed remote or null.
 */
async function getGitRemote(dir) {
  const cwd = path.resolve(dir || process.cwd());
  let url;
  try {
    url = execSync("git remote get-url origin", {
      encoding: "utf8",
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
  if (!url) return null;
  return parseRemoteUrl(url);
}

/**
 * Parse a git remote URL into provider and repo slug.
 * Supports https, git@ SSH, and GitLab host variants.
 * @param {string} url - e.g. https://github.com/owner/repo.git or git@github.com:owner/repo.git
 * @returns {{ provider: 'github'|'gitlab', repo: string, url: string }|null}
 */
function parseRemoteUrl(url) {
  const u = url.trim();
  let host = "";
  let pathPart = "";

  if (u.startsWith("git@")) {
    const colon = u.indexOf(":", 4);
    if (colon === -1) return null;
    host = u.slice(4, colon);
    pathPart = u.slice(colon + 1);
  } else if (u.startsWith("https://") || u.startsWith("http://")) {
    try {
      const parsed = new URL(u);
      host = parsed.hostname;
      pathPart = parsed.pathname.replace(/^\//, "");
    } catch {
      return null;
    }
  } else {
    return null;
  }

  const provider = host === "github.com" || host.endsWith(".github.com")
    ? "github"
    : host === "gitlab.com" || host.includes("gitlab")
      ? "gitlab"
      : null;
  if (!provider) return null;

  const repo = pathPart
    .replace(/\.git$/i, "")
    .replace(/\/$/, "");
  if (!repo || !repo.includes("/")) return null;

  return { provider, repo, url: u };
}

module.exports = {
  getGitRemote,
  parseRemoteUrl,
};
