"use strict";

/**
 * Parse .env-style content into a key-value object.
 * Handles KEY=value, KEY="value", KEY='value', # comments, and blank lines.
 * @param {string} content - Raw env file content.
 * @returns {{ keys: string[], env: Record<string, string> }} Keys in order, env map.
 */
function parseEnvContent(content) {
  const env = Object.create(null);
  const keys = [];
  const lines = String(content).split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();

    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\([\\"nr])/g, (_, c) => {
        if (c === "n") return "\n";
        if (c === "r") return "\r";
        return c;
      });
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1).replace(/\\'/g, "'");
    }

    if (!Object.hasOwn(env, key)) {
      keys.push(key);
    }
    env[key] = value;
  }

  return { keys, env };
}

/**
 * Serialize env object back to .env-style content, preserving key order.
 * @param {Record<string, string>} env - Key-value map.
 * @param {string[]} [keyOrder] - Optional key order; otherwise Object.keys(env).
 * @returns {string} .env file content.
 */
function serializeEnv(env, keyOrder) {
  const keys = Array.isArray(keyOrder) && keyOrder.length > 0
    ? keyOrder
    : Object.keys(env).filter((k) => Object.hasOwn(env, k)).sort();
  const lines = keys.map((key) => {
    const value = env[key];
    if (value == null) return `${key}=`;
    const safe = /^[a-zA-Z0-9_.-]*$/.test(value) ? value : `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
    return `${key}=${safe}`;
  });
  return lines.join("\n") + (lines.length ? "\n" : "");
}

module.exports = {
  parseEnvContent,
  serializeEnv,
};
